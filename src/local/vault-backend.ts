import type { App, DataAdapter, Stat } from "obsidian";
import {
	type Backend,
	BackendError,
	ConflictError,
	type Entry,
	type Expected,
	matchesExpected,
	NotFoundError,
	normalisePath,
	OtherBackendError,
	type PreconditionOptions,
	parentPath,
	pathKey,
	type WriteOptions,
} from "../backends/backend";

/** The `DataAdapter` methods {@link VaultBackend} uses. */
export type VaultAdapter = Pick<
	DataAdapter,
	| "exists"
	| "stat"
	| "list"
	| "readBinary"
	| "writeBinary"
	| "mkdir"
	| "rename"
	| "trashSystem"
	| "trashLocal"
>;

/** Obsidian's "Deleted files" setting (`trashOption`). */
export type TrashOption = "system" | "local" | "none";

/** Obsidian's local trash folder, at the root of the vault. */
export const LOCAL_TRASH_FOLDER = ".trash";

/**
 * Default {@link VaultBackend.mtimePrecisionMs}. Obsidian's adapters report
 * milliseconds, but the underlying file system may store less: HFS+ keeps
 * whole seconds and FAT/exFAT (e.g. Android SD cards) two seconds, and not
 * every adapter can set a requested mtime at all.
 */
export const DEFAULT_VAULT_MTIME_PRECISION_MS = 2000;

export interface VaultBackendOptions {
	/** Returns the user's "Deleted files" setting; defaults to `"system"`. */
	trashOption?: () => TrashOption | string | undefined;
	/** Overrides {@link DEFAULT_VAULT_MTIME_PRECISION_MS}. */
	mtimePrecisionMs?: number;
}

/**
 * The local vault as a {@link Backend}, built on Obsidian's `DataAdapter`
 * rather than the vault's file cache so hidden files (e.g. in `.obsidian`)
 * are visible too. Works with both the desktop and the mobile adapter.
 *
 * Local files have no revision, so preconditions compare `size` and `mtime`
 * (stat-then-write). Deletions go to the system or local trash according to
 * the user's setting and are never permanent. The local trash folder itself
 * is not listed.
 */
export class VaultBackend implements Backend {
	readonly mtimePrecisionMs: number;
	private readonly trashOption: () => TrashOption | string | undefined;

	constructor(
		private readonly adapter: VaultAdapter,
		options: VaultBackendOptions = {},
	) {
		this.mtimePrecisionMs =
			options.mtimePrecisionMs ?? DEFAULT_VAULT_MTIME_PRECISION_MS;
		this.trashOption = options.trashOption ?? (() => undefined);
	}

	/** Creates a backend for the vault of `app`, following its trash setting. */
	static fromApp(
		app: App,
		options: Omit<VaultBackendOptions, "trashOption"> = {},
	): VaultBackend {
		// `getConfig` is not part of Obsidian's public typings.
		const vault = app.vault as unknown as {
			getConfig?: (key: string) => unknown;
		};
		return new VaultBackend(app.vault.adapter, {
			...options,
			trashOption: () => {
				const value = vault.getConfig?.("trashOption");
				return typeof value === "string" ? value : undefined;
			},
		});
	}

	async list(folder: string): Promise<Entry[]> {
		const entry = await this.stat(folder);
		if (entry?.kind !== "folder") {
			throw new NotFoundError(`Folder not found: ${folder}`);
		}
		const listed = await this.call(`list ${folder}`, () =>
			this.adapter.list(adapterPath(folder)),
		);
		const result: Entry[] = [];
		for (const child of [...listed.folders, ...listed.files]) {
			const path = normalisePath(child);
			if (path === LOCAL_TRASH_FOLDER) {
				continue;
			}
			const childEntry = await this.stat(path);
			if (childEntry) {
				result.push(childEntry);
			}
		}
		return result;
	}

	async stat(path: string): Promise<Entry | null> {
		if (path === "") {
			return { path, kind: "folder", size: 0, mtime: 0 };
		}
		const stat = await this.call(`stat ${path}`, () => this.adapter.stat(path));
		return stat ? toEntry(path, stat) : null;
	}

	async read(path: string): Promise<ArrayBuffer> {
		const entry = await this.stat(path);
		if (entry?.kind !== "file") {
			throw new NotFoundError(`File not found: ${path}`);
		}
		return this.call(`read ${path}`, () => this.adapter.readBinary(path));
	}

	async write(
		path: string,
		data: ArrayBuffer,
		options: WriteOptions,
	): Promise<Entry> {
		const parent = await this.stat(parentPath(path));
		if (parent?.kind !== "folder") {
			throw new NotFoundError(`Parent folder not found: ${path}`);
		}
		const current = await this.stat(path);
		if (current?.kind === "folder") {
			throw new ConflictError(`A folder exists at ${path}`);
		}
		checkExpected(path, current, options.expected);
		await this.call(`write ${path}`, () =>
			this.adapter.writeBinary(path, data, { mtime: options.mtime }),
		);
		return this.statOrFail(path);
	}

	async mkdir(path: string): Promise<Entry> {
		let prefix = "";
		for (const segment of path.split("/").filter((s) => s !== "")) {
			prefix = prefix === "" ? segment : `${prefix}/${segment}`;
			const entry = await this.stat(prefix);
			if (entry?.kind === "file") {
				throw new ConflictError(`A file exists at ${prefix}`);
			}
			if (!entry) {
				const folder = prefix;
				await this.call(`mkdir ${folder}`, () => this.adapter.mkdir(folder));
			}
		}
		return this.statOrFail(path);
	}

	async rename(
		from: string,
		to: string,
		options: PreconditionOptions = {},
	): Promise<Entry> {
		const source = await this.stat(from);
		if (!source) {
			throw new NotFoundError(`Not found: ${from}`);
		}
		checkExpected(from, source, options.expected);
		const parent = await this.stat(parentPath(to));
		if (parent?.kind !== "folder") {
			throw new NotFoundError(`Target parent folder not found: ${to}`);
		}
		if (from === to) {
			return source;
		}
		if (pathKey(from) === pathKey(to)) {
			// Case-only rename: on case-insensitive storage `to` resolves to
			// `from`, so only a case-sensitive match is a real conflict, and
			// the rename goes through a temporary name.
			if (
				await this.call(`exists ${to}`, () => this.adapter.exists(to, true))
			) {
				throw new ConflictError(`Already exists: ${to}`);
			}
			const temp = `${to}.syncwell-${Date.now().toString(36)}.tmp`;
			await this.call(`rename ${from}`, () => this.adapter.rename(from, temp));
			await this.call(`rename ${from}`, () => this.adapter.rename(temp, to));
		} else {
			if (await this.stat(to)) {
				throw new ConflictError(`Already exists: ${to}`);
			}
			await this.call(`rename ${from}`, () => this.adapter.rename(from, to));
		}
		return this.statOrFail(to);
	}

	async delete(path: string, options: PreconditionOptions = {}): Promise<void> {
		const current = await this.stat(path);
		if (!current) {
			return;
		}
		checkExpected(path, current, options.expected);
		if (path === "") {
			throw new ConflictError("Cannot delete the vault root");
		}
		if (this.trashOption() === "system") {
			const trashed = await this.call(`delete ${path}`, () =>
				this.adapter.trashSystem(path),
			);
			if (trashed) {
				return;
			}
		}
		// "local", "none" and a failed system trash all use the vault's
		// `.trash` folder: Syncwell never deletes permanently.
		await this.call(`delete ${path}`, () => this.adapter.trashLocal(path));
	}

	async checkConnection(): Promise<void> {
		await this.call("list vault root", () =>
			this.adapter.list(adapterPath("")),
		);
	}

	private async statOrFail(path: string): Promise<Entry> {
		const entry = await this.stat(path);
		if (!entry) {
			throw new OtherBackendError(`Missing after operation: ${path}`);
		}
		return entry;
	}

	private async call<T>(what: string, fn: () => Promise<T>): Promise<T> {
		try {
			return await fn();
		} catch (error) {
			if (error instanceof BackendError) {
				throw error;
			}
			const code = (error as { code?: unknown } | null)?.code;
			const message = `Vault ${what} failed: ${String(error)}`;
			if (code === "ENOENT") {
				throw new NotFoundError(message, { cause: error });
			}
			throw new OtherBackendError(message, { cause: error });
		}
	}
}

/** Obsidian's adapters address the vault root as `/`. */
function adapterPath(path: string): string {
	return path === "" ? "/" : path;
}

function toEntry(path: string, stat: Stat): Entry {
	return stat.type === "folder"
		? { path, kind: "folder", size: 0, mtime: stat.mtime }
		: { path, kind: "file", size: stat.size, mtime: stat.mtime };
}

function checkExpected(
	path: string,
	current: Entry | null,
	expected: Expected | undefined,
): void {
	if (expected !== undefined && !matchesExpected(current, expected)) {
		throw new ConflictError(`${path} changed since it was last seen`);
	}
}
