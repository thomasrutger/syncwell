import {
	type Backend,
	baseName,
	ConflictError,
	type Entry,
	joinPath,
	NetworkError,
	NotFoundError,
	OtherBackendError,
	type PreconditionOptions,
	parentPath,
	type WriteOptions,
} from "../backend";
import type { KDriveFile } from "./client";
import type { KDriveConnection } from "./connection";
import { KDRIVE_ROOT_ID, type ResolvedFile } from "./resolver";

/** Maps a kDrive file or directory to a backend entry at `path`. */
export function toEntry(path: string, file: KDriveFile): Entry {
	const isFolder = file.type === "dir";
	const entry: Entry = {
		path,
		kind: isFolder ? "folder" : "file",
		size: isFolder ? 0 : (file.size ?? 0),
		mtime: (file.last_modified_at ?? 0) * 1000,
		id: String(file.id),
	};
	// Only the content hash is used as revision, so it never switches source;
	// without one the engine falls back to size and mtime.
	if (!isFolder && file.hash) {
		entry.revision = file.hash;
		entry.hash = file.hash;
	}
	return entry;
}

/**
 * Thrown when an item on kDrive is not in a final state (e.g. still
 * uploading, or an unknown status). Hiding it would look like a remote
 * deletion, so the sync must be retried later instead. It is a
 * {@link NetworkError}, so the engine treats it as transient.
 */
export class KDriveBusyError extends NetworkError {}

function isTrashed(file: KDriveFile): boolean {
	return file.status === "trashed" || file.status === "trash_inherited";
}

/** @throws KDriveBusyError unless the item is in a final state. */
function requireSettled(path: string, file: KDriveFile): void {
	const { status } = file;
	if (status != null && status !== "ok" && status !== "locked") {
		throw new KDriveBusyError(
			`"${path}" on kDrive is busy (status "${status}"); try again later.`,
		);
	}
}

/**
 * {@link Backend} for Infomaniak kDrive, rooted at the configured remote
 * folder. kDrive stores modification times in whole seconds.
 */
export class KDriveBackend implements Backend {
	readonly mtimePrecisionMs = 1000;

	constructor(readonly connection: KDriveConnection) {}

	async list(folder: string): Promise<Entry[]> {
		const children = await this.freshChildren(
			this.connection.drivePath(folder),
		);
		if (children === null) {
			throw new NotFoundError(`Folder "${folder}" does not exist on kDrive.`);
		}
		return this.toEntries(folder, children).map(([entry]) => entry);
	}

	async listAll(): Promise<Entry[]> {
		const rootPath = this.connection.drivePath("");
		const { resolver } = this.connection;
		for (let attempt = 0; ; attempt++) {
			const root = await resolver.resolve(rootPath);
			if (root?.kind !== "folder") {
				throw new NotFoundError(
					`The remote folder "/${this.connection.config.remoteFolder}" does not exist on kDrive.`,
				);
			}
			try {
				if (root.id !== KDRIVE_ROOT_ID) {
					try {
						const entries = await this.listDescendants(rootPath, root.id);
						if (entries !== null) {
							return entries;
						}
					} catch (error) {
						// The server rejected depth=unlimited: walk folder by folder.
						if (!(error instanceof OtherBackendError)) {
							throw error;
						}
					}
				}
				return await this.walk(rootPath, root.id);
			} catch (error) {
				if (!(error instanceof NotFoundError) || attempt > 0) {
					throw error;
				}
				resolver.invalidate(rootPath);
			}
		}
	}

	/**
	 * Lists the subtree in one paginated request and refreshes the cache.
	 * Returns `null` if the response is inconsistent (an item whose parent
	 * chain does not reach the root), so the caller can walk instead.
	 */
	private async listDescendants(
		rootPath: string,
		rootId: number,
	): Promise<Entry[] | null> {
		const files = (await this.connection.client.listDescendants(rootId)).filter(
			(f) => !isTrashed(f),
		);
		const byId = new Map(files.map((f) => [f.id, f]));
		const paths = new Map<number, string | null>([[rootId, ""]]);
		const pathOf = (file: KDriveFile): string | null => {
			const known = paths.get(file.id);
			if (known !== undefined) {
				return known;
			}
			paths.set(file.id, null); // guards against parent cycles
			const parent =
				file.parent_id === undefined ? undefined : byId.get(file.parent_id);
			const parentVaultPath =
				file.parent_id === rootId ? "" : parent ? pathOf(parent) : null;
			const path =
				parentVaultPath === null ? null : joinPath(parentVaultPath, file.name);
			paths.set(file.id, path);
			return path;
		};
		const cache = new Map<string, ResolvedFile>();
		const entries: Entry[] = [];
		for (const file of files) {
			const path = pathOf(file);
			if (path === null) {
				return null;
			}
			const drivePath = this.connection.drivePath(path);
			if (cache.has(drivePath)) {
				throw ambiguous(path);
			}
			cache.set(drivePath, {
				id: file.id,
				kind: file.type === "dir" ? "folder" : "file",
			});
			entries.push(toEntry(path, file));
		}
		// Checked after the loop so the cache is refreshed either way.
		this.connection.resolver.replaceSubtree(rootPath, cache);
		for (const [i, file] of files.entries()) {
			requireSettled(entries[i]?.path ?? "", file);
		}
		return entries;
	}

	/**
	 * Lists the subtree folder by folder. Subfolders deleted during the walk
	 * are skipped.
	 */
	private async walk(rootPath: string, rootId: number): Promise<Entry[]> {
		const { resolver } = this.connection;
		const result: Entry[] = [];
		const pending: { path: string; id: number }[] = [{ path: "", id: rootId }];
		for (let next = pending.pop(); next; next = pending.pop()) {
			const drivePath =
				next.path === "" ? rootPath : this.connection.drivePath(next.path);
			let children: KDriveFile[];
			try {
				children = await resolver.relist(drivePath, next.id);
			} catch (error) {
				if (!(error instanceof NotFoundError) || next.path === "") {
					throw error;
				}
				resolver.invalidate(drivePath);
				continue;
			}
			for (const [entry, file] of this.toEntries(next.path, children)) {
				result.push(entry);
				if (entry.kind === "folder") {
					pending.push({ path: entry.path, id: file.id });
				}
			}
		}
		return result;
	}

	async stat(path: string): Promise<Entry | null> {
		const drivePath = this.connection.drivePath(path);
		try {
			if (drivePath === "") {
				return toEntry(
					path,
					await this.connection.client.getFile(KDRIVE_ROOT_ID),
				);
			}
			const siblings = await this.freshChildren(parentPath(drivePath));
			if (siblings === null) {
				return null;
			}
			const name = baseName(drivePath);
			const matches = siblings.filter((f) => f.name.normalize("NFC") === name);
			if (matches.length > 1) {
				throw ambiguous(path);
			}
			const match = matches[0];
			if (!match) {
				return null;
			}
			requireSettled(path, match);
			return toEntry(path, match);
		} catch (error) {
			if (error instanceof NotFoundError) {
				return null;
			}
			throw error;
		}
	}

	read(_path: string): Promise<ArrayBuffer> {
		return notImplemented("read");
	}

	write(
		_path: string,
		_data: ArrayBuffer,
		_options: WriteOptions,
	): Promise<Entry> {
		return notImplemented("write");
	}

	mkdir(_path: string): Promise<Entry> {
		return notImplemented("mkdir");
	}

	rename(
		_from: string,
		_to: string,
		_options?: PreconditionOptions,
	): Promise<Entry> {
		return notImplemented("rename");
	}

	delete(_path: string, _options?: PreconditionOptions): Promise<void> {
		return notImplemented("delete");
	}

	checkConnection(): Promise<void> {
		return this.connection.checkConnection();
	}

	/**
	 * Freshly lists the folder at a drive-relative path, refreshing the path
	 * cache. Returns `null` if no folder exists there. Retries once from a
	 * re-resolved id when a cached id turns out to be stale.
	 */
	private async freshChildren(drivePath: string): Promise<KDriveFile[] | null> {
		const { resolver } = this.connection;
		for (let attempt = 0; ; attempt++) {
			const folder = await resolver.resolve(drivePath);
			if (folder?.kind !== "folder") {
				return null;
			}
			try {
				return await resolver.relist(drivePath, folder.id);
			} catch (error) {
				if (!(error instanceof NotFoundError) || attempt > 0) {
					throw error;
				}
				resolver.invalidate(drivePath);
			}
		}
	}

	/**
	 * Maps the children of the vault folder `folder` to entries, in order,
	 * paired with their kDrive files.
	 * @throws ConflictError if two names are equal after NFC normalisation.
	 * @throws KDriveBusyError if a child is not in a final state.
	 */
	private toEntries(
		folder: string,
		children: KDriveFile[],
	): [Entry, KDriveFile][] {
		const seen = new Set<string>();
		const result: [Entry, KDriveFile][] = [];
		for (const child of children) {
			const path = joinPath(folder, child.name);
			if (seen.has(path)) {
				throw ambiguous(path);
			}
			seen.add(path);
			requireSettled(path, child);
			result.push([toEntry(path, child), child]);
		}
		return result;
	}
}

function ambiguous(path: string): ConflictError {
	return new ConflictError(
		`Several items on kDrive are named "${path}" (differing only in Unicode normalisation).`,
	);
}

function notImplemented(operation: string): Promise<never> {
	return Promise.reject(
		new OtherBackendError(`kDrive ${operation} is not implemented yet.`),
	);
}
