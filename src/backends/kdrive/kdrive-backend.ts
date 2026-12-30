import {
	type Backend,
	baseName,
	type Change,
	type ChangesResult,
	ConflictError,
	type DeleteOptions,
	type Entry,
	type EntryKind,
	type Expected,
	InvalidPathError,
	joinPath,
	matchesExpected,
	NotFoundError,
	OtherBackendError,
	type PreconditionOptions,
	parentPath,
	type WriteOptions,
} from "../backend";
import {
	ACTIVITY_OVERLAP_S,
	encodeCursor,
	isSeconds,
	MAX_ACTIVITIES,
	MAX_CURSOR_AGE_S,
	MAX_SEEN,
	parseCursor,
	type TouchedPaths,
	touchedPaths,
} from "./changes";
import { isValidEtag, type KDriveFile } from "./client";
import type { KDriveConnection } from "./connection";
import { KDriveBusyError, KDriveForbiddenError } from "./errors";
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

export { KDriveBusyError };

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

/** A path looked up with a fresh listing of its parent folder. */
interface Located {
	/** Id of the parent folder. */
	parentId: number;
	/** Non-trashed children of the parent folder. */
	siblings: KDriveFile[];
	/** The item at the path, or `null` if there is none. */
	file: KDriveFile | null;
}

/**
 * {@link Backend} for Infomaniak kDrive, rooted at the configured remote
 * folder. kDrive stores modification times in whole seconds.
 *
 * Writes use the single-request upload endpoint, so files are limited to
 * `KDRIVE_MAX_UPLOAD_BYTES` (1 GB). `read` and `write` hold the whole file
 * in memory (through `requestUrl`), which can fail on mobile well below
 * that limit.
 *
 * Preconditions are checked with a fresh listing right before each
 * mutation. In addition, kDrive enforces them server-side where it can:
 * create-only writes use `conflict=error`, so they never overwrite, and
 * overwrites with a snapshot replace the checked file by id with
 * `If-Match: <etag>`, so a concurrent remote edit is rejected. Residual
 * races: an overwrite of a file without an ETag, and `rename`/`delete`
 * preconditions (these endpoints have no `If-Match`), are check-then-act; a
 * remote change in between is replaced or moved (deletes go to the kDrive
 * trash and overwrites keep a version, so both can be recovered).
 *
 * `changesSince` reads the kDrive activity log of the remote folder: the
 * activities name the touched paths, and each one is then looked up fresh,
 * so the reported changes describe the current state. It returns `reset`
 * whenever the log cannot be trusted to be complete (unknown actions,
 * unexpected paths or timestamps, the remote folder itself changed, a cursor
 * older than `MAX_CURSOR_AGE_S`, too many activities, or the endpoint is
 * unavailable). See `changes.ts` for the API details that are unverified.
 * When the remote folder is the drive root it always returns `reset`, until
 * the activity path format is verified live (#23).
 */
export class KDriveBackend implements Backend {
	readonly mtimePrecisionMs = 1000;

	constructor(readonly connection: KDriveConnection) {}

	async list(folder: string): Promise<Entry[]> {
		const listed = await this.freshChildren(this.connection.drivePath(folder));
		if (listed === null) {
			throw new NotFoundError(`Folder "${folder}" does not exist on kDrive.`);
		}
		return this.toEntries(folder, listed.children).map(([entry]) => entry);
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
		try {
			if (this.connection.drivePath(path) === "") {
				return toEntry(
					path,
					await this.connection.client.getFile(KDRIVE_ROOT_ID),
				);
			}
			const file = (await this.locate(path))?.file;
			if (!file) {
				return null;
			}
			requireSettled(path, file);
			return toEntry(path, file);
		} catch (error) {
			if (error instanceof NotFoundError) {
				return null;
			}
			throw error;
		}
	}

	async read(path: string): Promise<ArrayBuffer> {
		const drivePath = this.connection.drivePath(path);
		const { resolver, client } = this.connection;
		for (let attempt = 0; ; attempt++) {
			const file = await resolver.resolve(drivePath);
			if (file?.kind !== "file") {
				throw new NotFoundError(`File "${path}" does not exist on kDrive.`);
			}
			try {
				return await client.download(file.id);
			} catch (error) {
				if (!(error instanceof NotFoundError) || attempt > 0) {
					throw error;
				}
				// The cached id is stale: re-resolve from a fresh listing.
				resolver.invalidate(parentPath(drivePath));
			}
		}
	}

	async write(
		path: string,
		data: ArrayBuffer,
		options: WriteOptions,
	): Promise<Entry> {
		requireNotRoot(path, "write");
		const located = await this.locate(path);
		if (located === null) {
			throw new NotFoundError(
				`The parent folder of "${path}" does not exist on kDrive.`,
			);
		}
		const { file } = located;
		if (file) {
			requireSettled(path, file);
			if (file.type === "dir") {
				throw new ConflictError(`"${path}" is a folder on kDrive.`);
			}
		}
		checkExpected(path, file, options.expected);
		const drivePath = this.connection.drivePath(path);
		const name = baseName(drivePath);
		checkCaseClash(path, located.siblings, name);
		const { client, resolver } = this.connection;
		const lastModifiedAt = Math.floor(options.mtime / 1000);
		// With a snapshot, replace exactly the checked file and let kDrive
		// reject the upload (HTTP 412) if it changed since the listing.
		const guarded =
			file !== null && options.expected != null && isValidEtag(file.etag);
		let uploaded = await client.upload(
			guarded
				? { fileId: file.id, ifMatch: file.etag ?? "", lastModifiedAt }
				: {
						directoryId: located.parentId,
						fileName: name,
						conflict: options.expected === null ? "error" : "version",
						lastModifiedAt,
					},
			data,
		);
		if (!uploaded.hash || (guarded && uploaded.parent_id === undefined)) {
			uploaded = await client.getFile(uploaded.id);
		}
		// An upload by id follows the file: if it was renamed, moved or
		// trashed after the check, the content did not land at `path`.
		if (guarded && !isAt(uploaded, located.parentId, name)) {
			resolver.invalidate(drivePath);
			throw new ConflictError(
				`"${path}" was moved, renamed or deleted on kDrive during the upload.`,
			);
		}
		resolver.remember(drivePath, { id: uploaded.id, kind: "file" });
		return toEntry(path, uploaded);
	}

	async mkdir(path: string): Promise<Entry> {
		const drivePath = this.connection.drivePath(path);
		const { client, resolver } = this.connection;
		for (let attempt = 0; ; attempt++) {
			try {
				if (drivePath !== "") {
					// Refreshes the cache, so a stale entry is not trusted.
					const located = await this.locate(path);
					if (located?.file) {
						if (located.file.type !== "dir") {
							throw new ConflictError(`"${path}" is a file on kDrive.`);
						}
						return toEntry(path, located.file);
					}
					if (located) {
						checkCaseClash(path, located.siblings, baseName(drivePath));
					}
				}
				const folder = await resolver.ensureFolder(drivePath);
				return toEntry(path, await client.getFile(folder.id));
			} catch (error) {
				if (!(error instanceof NotFoundError) || attempt > 0) {
					throw error;
				}
				// A cached parent was deleted remotely: start from scratch.
				resolver.clear();
			}
		}
	}

	async rename(
		from: string,
		to: string,
		options: PreconditionOptions = {},
	): Promise<Entry> {
		requireNotRoot(from, "rename");
		requireNotRoot(to, "rename");
		const source = await this.locate(from);
		const file = source?.file;
		if (!file) {
			throw new NotFoundError(`"${from}" does not exist on kDrive.`);
		}
		requireSettled(from, file);
		checkExpected(from, file, options.expected);
		if (from === to) {
			return toEntry(to, file);
		}
		if (to.startsWith(`${from}/`)) {
			throw new InvalidPathError(`Cannot move "${from}" into itself.`);
		}
		const target = await this.locate(to);
		if (target === null) {
			throw new NotFoundError(
				`The target folder of "${to}" does not exist on kDrive.`,
			);
		}
		if (target.file) {
			throw new ConflictError(`"${to}" already exists on kDrive.`);
		}
		const toDrive = this.connection.drivePath(to);
		const name = baseName(toDrive);
		checkCaseClash(to, target.siblings, name, file.id);
		const { client, resolver } = this.connection;
		if (target.parentId === source?.parentId) {
			await this.renameInPlace(file, name);
		} else {
			await client.move(file.id, target.parentId, name);
		}
		resolver.invalidate(this.connection.drivePath(from));
		resolver.remember(toDrive, {
			id: file.id,
			kind: file.type === "dir" ? "folder" : "file",
		});
		return toEntry(to, await client.getFile(file.id));
	}

	async delete(path: string, options: DeleteOptions = {}): Promise<void> {
		requireNotRoot(path, "delete");
		const file = (await this.locate(path))?.file;
		if (!file) {
			return;
		}
		checkExpected(path, file, options.expected);
		if (options.onlyIfEmpty && file.type === "dir") {
			const children = await this.list(path).catch((error: unknown) => {
				if (error instanceof NotFoundError) return [];
				throw error;
			});
			if (children.length > 0) {
				throw new ConflictError(`Folder "${path}" is not empty.`);
			}
		}
		try {
			await this.connection.client.trash(file.id);
		} catch (error) {
			if (!(error instanceof NotFoundError)) {
				throw error;
			}
		}
		this.connection.resolver.invalidate(this.connection.drivePath(path));
	}

	checkConnection(): Promise<void> {
		return this.connection.checkConnection();
	}

	async changesSince(cursor: string | null): Promise<ChangesResult> {
		const rootPath = this.connection.drivePath("");
		const { client, resolver } = this.connection;
		const root = await resolver.resolve(rootPath);
		if (root?.kind !== "folder") {
			throw new NotFoundError(
				`The remote folder "/${this.connection.config.remoteFolder}" does not exist on kDrive.`,
			);
		}
		// With the drive root as remote folder, every activity path is in
		// scope, so a deleted item logged in an unexpected path format would
		// be reported as a delete of the wrong path and the real delete lost.
		// Live items are checked against their ids, deleted ones cannot be.
		// Until the format is verified live (#23), always use a full listing.
		if (root.id === KDRIVE_ROOT_ID) {
			return { type: "reset" };
		}
		const parsed = cursor === null ? null : parseCursor(cursor);
		if (cursor !== null && parsed?.rootId !== root.id) {
			return { type: "reset" };
		}
		try {
			let since = parsed?.since;
			if (since === undefined) {
				const { responseAt } = await client.listActivities(root.id);
				if (!isSeconds(responseAt)) {
					return { type: "reset" };
				}
				since = responseAt - ACTIVITY_OVERLAP_S;
			}
			// One second earlier in case `from_date` is exclusive.
			const log = await client.listActivities(
				root.id,
				since - 1,
				MAX_ACTIVITIES,
			);
			const { responseAt } = log;
			if (
				log.truncated ||
				log.activities.length > MAX_ACTIVITIES ||
				!isSeconds(responseAt) ||
				responseAt - since > MAX_CURSOR_AGE_S ||
				// Timestamps in another unit or format would silently drop activities.
				log.activities.some(
					(a) => !isSeconds(a.created_at) || a.created_at > responseAt + 3600,
				)
			) {
				return { type: "reset" };
			}
			const activities = log.activities.filter((a) => a.created_at >= since);
			const next = Math.max(since, responseAt - ACTIVITY_OVERLAP_S);
			const seenNext = activities
				.filter((a) => a.created_at >= next)
				.map((a) => a.id);
			if (seenNext.length > MAX_SEEN) {
				return { type: "reset" };
			}
			let changes: Change[] = [];
			if (parsed) {
				const seen = new Set(parsed.seen);
				const touched = touchedPaths(
					activities.filter((a) => !seen.has(a.id)),
					root.id,
					this.connection.config.remoteFolder,
				);
				const current = touched && (await this.currentState(touched));
				if (!current) {
					return { type: "reset" };
				}
				changes = current;
			}
			return {
				type: "changes",
				changes,
				cursor: encodeCursor({ rootId: root.id, since: next, seen: seenNext }),
			};
		} catch (error) {
			// The activity endpoint is missing, forbidden or rejected the query,
			// or the remote folder was replaced: fall back to a full listing,
			// which reports a real permission problem itself.
			if (
				error instanceof OtherBackendError ||
				error instanceof NotFoundError ||
				error instanceof KDriveForbiddenError
			) {
				resolver.invalidate(rootPath);
				return { type: "reset" };
			}
			throw error;
		}
	}

	/**
	 * Looks up every touched path and reports its current state: moves
	 * first, then deletions, then changed entries (parents first). A folder
	 * that exists, also a moved one, is reported with its whole subtree: a
	 * folder moved in or restored brings descendants without activities of
	 * their own, and a moved folder may be unknown at its old path if an
	 * earlier call saw it mid-move. Returns `null` if a live item is not
	 * where the log says, so the log's paths cannot be trusted.
	 */
	private async currentState(touched: TouchedPaths): Promise<Change[] | null> {
		const listings = new Map<
			string,
			Promise<{ id: number; children: KDriveFile[] } | null>
		>();
		const lookup = async (path: string): Promise<Entry | null> => {
			const drivePath = this.connection.drivePath(path);
			const parent = parentPath(drivePath);
			let listing = listings.get(parent);
			if (!listing) {
				listing = this.freshChildren(parent);
				listings.set(parent, listing);
			}
			const children = (await listing)?.children ?? [];
			const name = baseName(drivePath);
			const matches = children.filter((f) => f.name.normalize("NFC") === name);
			if (matches.length > 1) {
				throw ambiguous(path);
			}
			const file = matches[0];
			if (!file) {
				return null;
			}
			requireSettled(path, file);
			return toEntry(path, file);
		};
		const mismatch = (path: string, entry: Entry | null): boolean => {
			const id = touched.expected.get(path);
			return id !== undefined && entry?.id !== String(id);
		};

		const moves: Change[] = [];
		const changed = new Map<string, Entry>();
		const pending = new Map(touched.paths);
		for (const move of touched.moves) {
			const [before, after] = await Promise.all([
				lookup(move.from),
				lookup(move.to),
			]);
			if (mismatch(move.from, before) || mismatch(move.to, after)) {
				return null;
			}
			if (before === null && after?.id === String(move.fileId)) {
				moves.push({ type: "moved", from: move.from, entry: after });
				pending.delete(move.from);
				pending.delete(move.to);
				if (after.kind === "folder") {
					for (const child of await this.subtree(after.path)) {
						changed.set(child.path, child);
					}
				}
			}
		}
		const deleted: Change[] = [];
		for (const [path, kind] of [...pending].sort(([a], [b]) => compare(a, b))) {
			const entry = await lookup(path);
			if (mismatch(path, entry)) {
				return null;
			}
			if (entry === null) {
				deleted.push({ type: "deleted", path, kind: deletedKind(kind) });
				continue;
			}
			changed.set(path, entry);
			if (entry.kind === "folder") {
				for (const child of await this.subtree(path)) {
					changed.set(child.path, child);
				}
			}
		}
		const sorted = [...changed.values()].sort((a, b) =>
			compare(a.path, b.path),
		);
		return [
			...moves,
			...deleted,
			...sorted.map((entry): Change => ({ type: "changed", entry })),
		];
	}

	/** Lists everything below a vault folder, folder by folder. */
	private async subtree(folder: string): Promise<Entry[]> {
		const result: Entry[] = [];
		const pending = [folder];
		for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
			for (const entry of await this.list(next)) {
				result.push(entry);
				if (entry.kind === "folder") {
					pending.push(entry.path);
				}
			}
		}
		return result;
	}

	/**
	 * Renames in place. kDrive may refuse a rename that only changes case as
	 * a clash with the item itself; then it renames via a temporary name.
	 */
	private async renameInPlace(file: KDriveFile, name: string): Promise<void> {
		const { client } = this.connection;
		try {
			await client.rename(file.id, name);
		} catch (error) {
			const caseOnly =
				file.name.normalize("NFC").toLowerCase() === name.toLowerCase();
			if (!(error instanceof ConflictError) || !caseOnly) {
				throw error;
			}
			await client.rename(file.id, `${name}.syncwell-${Date.now()}.tmp`);
			try {
				await client.rename(file.id, name);
			} catch (second) {
				// Restore the original name rather than leave the temporary one.
				await client.rename(file.id, file.name).catch(() => undefined);
				throw second;
			}
		}
	}

	/**
	 * Looks up a vault path (not the root) with a fresh listing of its
	 * parent. Returns `null` if the parent folder does not exist.
	 * @throws ConflictError if several names match after NFC normalisation.
	 */
	private async locate(path: string): Promise<Located | null> {
		const drivePath = this.connection.drivePath(path);
		const parent = await this.freshChildren(parentPath(drivePath));
		if (parent === null) {
			return null;
		}
		const name = baseName(drivePath);
		const matches = parent.children.filter(
			(f) => f.name.normalize("NFC") === name,
		);
		if (matches.length > 1) {
			throw ambiguous(path);
		}
		return {
			parentId: parent.id,
			siblings: parent.children,
			file: matches[0] ?? null,
		};
	}

	/**
	 * Freshly lists the folder at a drive-relative path, refreshing the path
	 * cache. Returns `null` if no folder exists there. Retries once from a
	 * re-resolved id when a cached id turns out to be stale.
	 */
	private async freshChildren(
		drivePath: string,
	): Promise<{ id: number; children: KDriveFile[] } | null> {
		const { resolver } = this.connection;
		for (let attempt = 0; ; attempt++) {
			const folder = await resolver.resolve(drivePath);
			if (folder?.kind !== "folder") {
				return null;
			}
			try {
				return {
					id: folder.id,
					children: await resolver.relist(drivePath, folder.id),
				};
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

function compare(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Kind reported for a path that no longer exists. When the activities do
 * not say, `folder` is used: nothing exists at or below the path, so a
 * deleted folder (which covers its subtree) is still accurate.
 */
function deletedKind(kind: EntryKind | undefined): EntryKind {
	return kind ?? "folder";
}

function ambiguous(path: string): ConflictError {
	return new ConflictError(
		`Several items on kDrive are named "${path}" (differing only in Unicode normalisation).`,
	);
}

/** Whether `file` is a live item named `name` in folder `parentId`. */
function isAt(file: KDriveFile, parentId: number, name: string): boolean {
	return (
		!isTrashed(file) &&
		file.name.normalize("NFC") === name &&
		(file.parent_id === undefined || file.parent_id === parentId)
	);
}

function requireNotRoot(path: string, operation: string): void {
	if (path === "") {
		throw new InvalidPathError(`Cannot ${operation} the root folder.`);
	}
}

/** @throws ConflictError unless `file` matches the precondition. */
function checkExpected(
	path: string,
	file: KDriveFile | null,
	expected: Expected | undefined,
): void {
	if (
		expected !== undefined &&
		!matchesExpected(file && toEntry(path, file), expected)
	) {
		throw new ConflictError(
			`"${path}" on kDrive changed since it was last seen.`,
		);
	}
}

/**
 * kDrive treats names that differ only in case as the same name, so
 * creating `name` would clash with (or overwrite) such a sibling.
 * @throws ConflictError if a sibling other than `except` clashes.
 */
function checkCaseClash(
	path: string,
	siblings: KDriveFile[],
	name: string,
	except?: number,
): void {
	const lower = name.toLowerCase();
	const clash = siblings.find((f) => {
		const other = f.name.normalize("NFC");
		return f.id !== except && other !== name && other.toLowerCase() === lower;
	});
	if (clash) {
		throw new ConflictError(
			`Cannot create "${path}" on kDrive: "${clash.name}" already exists and differs only in case.`,
		);
	}
}
