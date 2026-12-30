import {
	type Backend,
	baseName,
	ConflictError,
	type Entry,
	joinPath,
	NotFoundError,
	OtherBackendError,
	type PreconditionOptions,
	parentPath,
	type WriteOptions,
} from "../backend";
import type { KDriveFile } from "./client";
import type { KDriveConnection } from "./connection";
import { KDRIVE_ROOT_ID } from "./resolver";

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
	if (!isFolder) {
		// The content hash changes exactly when the content does; prefer it.
		const revision = file.hash || file.etag;
		if (revision) {
			entry.revision = revision;
		}
		if (file.hash) {
			entry.hash = file.hash;
		}
	}
	return entry;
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
		return this.toEntries(folder, children);
	}

	async listAll(): Promise<Entry[]> {
		const rootChildren = await this.freshChildren(
			this.connection.drivePath(""),
		);
		if (rootChildren === null) {
			throw new NotFoundError(
				`The remote folder "/${this.connection.config.remoteFolder}" does not exist on kDrive.`,
			);
		}
		const result: Entry[] = [];
		const pending: { path: string; children: KDriveFile[] }[] = [
			{ path: "", children: rootChildren },
		];
		for (let next = pending.pop(); next; next = pending.pop()) {
			const entries = this.toEntries(next.path, next.children);
			for (const [i, entry] of entries.entries()) {
				result.push(entry);
				const file = next.children[i];
				if (entry.kind === "folder" && file) {
					const children = await this.connection.resolver.relist(
						this.connection.drivePath(entry.path),
						file.id,
					);
					pending.push({ path: entry.path, children });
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
			return matches[0] ? toEntry(path, matches[0]) : null;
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

	/** Maps children of the vault folder `folder` to entries, in order. */
	private toEntries(folder: string, children: KDriveFile[]): Entry[] {
		const seen = new Set<string>();
		return children.map((child) => {
			const path = joinPath(folder, child.name);
			if (seen.has(path)) {
				throw ambiguous(path);
			}
			seen.add(path);
			return toEntry(path, child);
		});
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
