import {
	type Backend,
	type Change,
	type ChangesResult,
	ConflictError,
	type DeleteOptions,
	type Entry,
	type EntryKind,
	InvalidPathError,
	matchesExpected,
	NotFoundError,
	normalisePath,
	type PreconditionOptions,
	parentPath,
	type WriteOptions,
} from "../backend";

/** Names of the {@link Backend} operations that support fault injection. */
export type MemoryOperation =
	| "list"
	| "listAll"
	| "stat"
	| "read"
	| "write"
	| "mkdir"
	| "rename"
	| "delete"
	| "checkConnection"
	| "changesSince";

export interface MemoryBackendOptions {
	/** Granularity of stored mtimes; written mtimes are rounded down. Default `1`. */
	mtimePrecisionMs?: number;
	/** Whether entries carry a `revision`. Default `true`. */
	revisions?: boolean;
	/** Whether to provide the `listAll` fast path. Default `true`. */
	listAll?: boolean;
	/** Whether to provide `changesSince`. Default `true`. */
	changes?: boolean;
	/** Clock used for folder mtimes and trash timestamps. Default `Date.now`. */
	now?: () => number;
}

/** An item moved to the trash by {@link MemoryBackend.delete}. */
export interface TrashItem {
	/** The deleted entry, as it was at deletion time. */
	entry: Entry;
	/** Descendants of a deleted folder, with their content for files. */
	descendants: { entry: Entry; data?: ArrayBuffer }[];
	/** Content of a deleted file. */
	data?: ArrayBuffer;
	deletedAt: number;
}

interface Node {
	kind: EntryKind;
	mtime: number;
	id: string;
	revision?: string;
	data?: ArrayBuffer;
}

interface Fault {
	error: Error;
	remaining: number;
}

/**
 * An in-memory {@link Backend} for tests. Besides following the backend
 * contract it records deleted items in {@link trash}, keeps a change log for
 * {@link changesSince} and can inject failures and delays per operation.
 *
 * Every operation is atomic: injected delays happen before the operation
 * touches any state.
 */
export class MemoryBackend implements Backend {
	readonly mtimePrecisionMs: number;
	readonly listAll?: () => Promise<Entry[]>;
	readonly changesSince?: (cursor: string | null) => Promise<ChangesResult>;

	/** Deleted items, oldest first. */
	readonly trash: TrashItem[] = [];

	private readonly nodes = new Map<string, Node>();
	private readonly revisions: boolean;
	private readonly now: () => number;
	private nextId = 1;
	private nextRevision = 1;

	private log: Change[] = [];
	/** Sequence number of the first change in {@link log}. */
	private logStart = 0;
	/** Generation of the change log; bumped by {@link expireCursors}. */
	private epoch = 0;

	private readonly faults = new Map<MemoryOperation, Fault[]>();
	private readonly delays = new Map<MemoryOperation | "*", number>();
	private readonly callCounts = new Map<MemoryOperation, number>();

	constructor(options: MemoryBackendOptions = {}) {
		this.mtimePrecisionMs = options.mtimePrecisionMs ?? 1;
		if (!(this.mtimePrecisionMs >= 1)) {
			throw new RangeError("mtimePrecisionMs must be at least 1");
		}
		this.revisions = options.revisions ?? true;
		this.now = options.now ?? Date.now;
		this.nodes.set("", this.newNode("folder", this.now()));
		if (options.listAll ?? true) {
			this.listAll = () => this.op("listAll", () => this.doListAll());
		}
		if (options.changes ?? true) {
			this.changesSince = (cursor) =>
				this.op("changesSince", () => this.doChangesSince(cursor));
		}
	}

	// --- Test helpers -----------------------------------------------------

	/**
	 * Makes the next `count` calls of `operation` reject with `error` without
	 * touching any state. Queued faults are used in order.
	 */
	failNext(operation: MemoryOperation, error: Error, count = 1): void {
		const queue = this.faults.get(operation) ?? [];
		queue.push({ error, remaining: count });
		this.faults.set(operation, queue);
	}

	/** Delays every call of `operation` (or all operations with `"*"`). */
	setDelay(operation: MemoryOperation | "*", ms: number): void {
		if (ms > 0) {
			this.delays.set(operation, ms);
		} else {
			this.delays.delete(operation);
		}
	}

	/** Removes all pending faults and delays. */
	clearFaults(): void {
		this.faults.clear();
		this.delays.clear();
	}

	/** Number of calls of `operation` so far, including failed ones. */
	calls(operation: MemoryOperation): number {
		return this.callCounts.get(operation) ?? 0;
	}

	/** Invalidates all cursors, so the next `changesSince` returns `reset`. */
	expireCursors(): void {
		this.epoch++;
		this.logStart += this.log.length;
		this.log = [];
	}

	// --- Backend ----------------------------------------------------------

	list(folder: string): Promise<Entry[]> {
		return this.op("list", () => {
			this.checkPath(folder);
			const node = this.nodes.get(folder);
			if (node?.kind !== "folder") {
				throw new NotFoundError(`Folder not found: ${folder}`);
			}
			return this.paths()
				.filter((p) => p !== "" && parentPath(p) === folder)
				.map((p) => this.entry(p));
		});
	}

	stat(path: string): Promise<Entry | null> {
		return this.op("stat", () => {
			this.checkPath(path);
			return this.nodes.has(path) ? this.entry(path) : null;
		});
	}

	read(path: string): Promise<ArrayBuffer> {
		return this.op("read", () => {
			this.checkPath(path);
			const node = this.nodes.get(path);
			if (node?.kind !== "file" || !node.data) {
				throw new NotFoundError(`File not found: ${path}`);
			}
			return node.data.slice(0);
		});
	}

	write(
		path: string,
		data: ArrayBuffer,
		options: WriteOptions,
	): Promise<Entry> {
		return this.op("write", () => {
			this.checkPath(path);
			if (path === "") {
				throw new ConflictError("Cannot write to the root folder");
			}
			const current = this.nodes.get(path);
			if (current?.kind === "folder") {
				throw new ConflictError(`A folder exists at ${path}`);
			}
			if (this.nodes.get(parentPath(path))?.kind !== "folder") {
				throw new NotFoundError(`Parent folder not found: ${path}`);
			}
			if (
				options.expected !== undefined &&
				!matchesExpected(current ? this.entry(path) : null, options.expected)
			) {
				throw new ConflictError(`Precondition failed: ${path}`);
			}
			const node = this.newNode("file", this.roundMtime(options.mtime));
			node.data = data.slice(0);
			if (current) {
				node.id = current.id;
			}
			this.nodes.set(path, node);
			const entry = this.entry(path);
			this.record({ type: "changed", entry });
			return entry;
		});
	}

	mkdir(path: string): Promise<Entry> {
		return this.op("mkdir", () => {
			this.checkPath(path);
			const segments = path === "" ? [] : path.split("/");
			for (let i = 1; i <= segments.length; i++) {
				const p = segments.slice(0, i).join("/");
				if (this.nodes.get(p)?.kind === "file") {
					throw new ConflictError(`A file exists at ${p}`);
				}
			}
			for (let i = 1; i <= segments.length; i++) {
				const p = segments.slice(0, i).join("/");
				if (!this.nodes.has(p)) {
					this.nodes.set(p, this.newNode("folder", this.now()));
					this.record({ type: "changed", entry: this.entry(p) });
				}
			}
			return this.entry(path);
		});
	}

	rename(
		from: string,
		to: string,
		options?: PreconditionOptions,
	): Promise<Entry> {
		return this.op("rename", () => {
			this.checkPath(from);
			this.checkPath(to);
			if (from === "" || to === "") {
				throw new InvalidPathError("Cannot rename the root folder");
			}
			const node = this.nodes.get(from);
			if (!node) {
				throw new NotFoundError(`Not found: ${from}`);
			}
			if (this.nodes.get(parentPath(to))?.kind !== "folder") {
				throw new NotFoundError(`Target parent folder not found: ${to}`);
			}
			if (
				options?.expected !== undefined &&
				!matchesExpected(this.entry(from), options.expected)
			) {
				throw new ConflictError(`Precondition failed: ${from}`);
			}
			if (from === to) {
				return this.entry(to);
			}
			if (this.nodes.has(to)) {
				throw new ConflictError(`Already exists: ${to}`);
			}
			if (to.startsWith(`${from}/`)) {
				throw new InvalidPathError(`Cannot move ${from} into itself`);
			}
			for (const p of [from, ...this.descendants(from)]) {
				const moved = this.nodes.get(p) as Node;
				this.nodes.delete(p);
				this.nodes.set(to + p.slice(from.length), moved);
			}
			const entry = this.entry(to);
			this.record({ type: "moved", from, entry });
			return entry;
		});
	}

	delete(path: string, options?: DeleteOptions): Promise<void> {
		return this.op("delete", () => {
			this.checkPath(path);
			if (path === "") {
				throw new InvalidPathError("Cannot delete the root folder");
			}
			const node = this.nodes.get(path);
			if (!node) {
				return;
			}
			if (
				options?.expected !== undefined &&
				!matchesExpected(this.entry(path), options.expected)
			) {
				throw new ConflictError(`Precondition failed: ${path}`);
			}
			if (options?.onlyIfEmpty && this.descendants(path).length > 0) {
				throw new ConflictError(`Folder not empty: ${path}`);
			}
			const descendants = this.descendants(path).map((p) => {
				const d = this.nodes.get(p) as Node;
				return { entry: this.entry(p), data: d.data?.slice(0) };
			});
			this.trash.push({
				entry: this.entry(path),
				descendants,
				data: node.data?.slice(0),
				deletedAt: this.now(),
			});
			for (const p of [path, ...this.descendants(path)]) {
				this.nodes.delete(p);
			}
			this.record({ type: "deleted", path, kind: node.kind });
		});
	}

	checkConnection(): Promise<void> {
		return this.op("checkConnection", () => undefined);
	}

	// --- Internals --------------------------------------------------------

	private doListAll(): Entry[] {
		return this.paths()
			.filter((p) => p !== "")
			.map((p) => this.entry(p));
	}

	private doChangesSince(cursor: string | null): ChangesResult {
		const end = this.logStart + this.log.length;
		if (cursor === null) {
			return { type: "changes", changes: [], cursor: this.cursor(end) };
		}
		const match = /^(\d+):(\d+)$/.exec(cursor);
		const seq = Number(match?.[2]);
		if (
			!match ||
			Number(match[1]) !== this.epoch ||
			seq < this.logStart ||
			seq > end
		) {
			return { type: "reset" };
		}
		const changes = this.log
			.slice(seq - this.logStart)
			.map((c) => structuredClone(c));
		return { type: "changes", changes, cursor: this.cursor(end) };
	}

	private cursor(seq: number): string {
		return `${this.epoch}:${seq}`;
	}

	private record(change: Change): void {
		this.log.push(structuredClone(change));
	}

	private async op<T>(operation: MemoryOperation, fn: () => T): Promise<T> {
		this.callCounts.set(operation, this.calls(operation) + 1);
		const delay = this.delays.get(operation) ?? this.delays.get("*") ?? 0;
		if (delay > 0) {
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
		const queue = this.faults.get(operation);
		const fault = queue?.[0];
		if (queue && fault) {
			if (--fault.remaining <= 0) {
				queue.shift();
			}
			throw fault.error;
		}
		return fn();
	}

	private checkPath(path: string): void {
		if (normalisePath(path) !== path) {
			throw new InvalidPathError(`Path is not normalised: ${path}`);
		}
	}

	private newNode(kind: EntryKind, mtime: number): Node {
		const node: Node = { kind, mtime, id: `m${this.nextId++}` };
		if (kind === "file" && this.revisions) {
			node.revision = `r${this.nextRevision++}`;
		}
		return node;
	}

	private roundMtime(mtime: number): number {
		const p = this.mtimePrecisionMs;
		return Math.floor(mtime / p) * p;
	}

	private paths(): string[] {
		return [...this.nodes.keys()].sort();
	}

	private descendants(path: string): string[] {
		const prefix = `${path}/`;
		return this.paths().filter((p) => p.startsWith(prefix));
	}

	private entry(path: string): Entry {
		const node = this.nodes.get(path) as Node;
		const entry: Entry = {
			path,
			kind: node.kind,
			size: node.data?.byteLength ?? 0,
			mtime: node.mtime,
			id: node.id,
		};
		if (node.revision !== undefined) {
			entry.revision = node.revision;
		}
		return entry;
	}
}
