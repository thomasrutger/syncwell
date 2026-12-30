/**
 * The storage backend interface.
 *
 * The sync engine only talks to storage through {@link Backend}. Remote
 * services (kDrive, ...), the local vault and the in-memory test backend all
 * implement it, so nothing here may depend on a particular storage service.
 *
 * Paths are vault-relative and normalised with {@link normalisePath}:
 * `/`-separated, Unicode NFC, no leading or trailing slash. The root folder is
 * the empty string `""`. Backend methods require already-normalised paths;
 * callers normalise. Paths are case-preserving and compared exactly; use
 * {@link pathKey} to detect names that collide on case-insensitive storage.
 */

/** Whether an entry is a file or a folder. */
export type EntryKind = "file" | "folder";

/**
 * A file or folder as seen by a backend.
 *
 * Change detection: a file changed if its `revision` differs (when both
 * values have one) or otherwise if its `size` or `mtime` differs. Folder
 * `size`, `mtime` and `revision` are not meaningful for diffing.
 */
export interface Entry {
	/** Normalised vault-relative path. */
	path: string;
	kind: EntryKind;
	/** Size in bytes; `0` for folders. */
	size: number;
	/**
	 * Last modification time in milliseconds since the Unix epoch, exactly as
	 * the backend reports it (possibly rounded, see
	 * {@link Backend.mtimePrecisionMs}).
	 */
	mtime: number;
	/**
	 * Opaque revision or etag that the backend changes whenever the content
	 * changes. Only comparable to values from the same backend. Omit it rather
	 * than use a client-settable value such as an uploaded modification time.
	 */
	revision?: string;
	/** Content hash, if the backend provides one (e.g. `"sha256:..."`). */
	hash?: string;
	/** Backend-specific identifier (e.g. a kDrive file id), if any. */
	id?: string;
}

/** The state of a file the engine last saw, used as a precondition. */
export interface Snapshot {
	revision?: string;
	size: number;
	mtime: number;
}

/**
 * Optimistic-concurrency precondition: a {@link Snapshot} the current file
 * must still match, or `null` meaning nothing may exist at the path.
 */
export type Expected = Snapshot | null;

/** Options for {@link Backend.write}. */
export interface WriteOptions {
	/** Modification time to record, in milliseconds since the Unix epoch. */
	mtime: number;
	/**
	 * Precondition checked before writing; on mismatch the write throws a
	 * {@link ConflictError}. Every backend must check it (with
	 * {@link matchesExpected}, at least as stat-then-write) and never ignore
	 * it. `null` means create-only. Omit it for an unconditional write.
	 */
	expected?: Expected;
}

/** Options for {@link Backend.rename} and {@link Backend.delete}. */
export interface PreconditionOptions {
	/**
	 * Snapshot the file at the source path must still match; otherwise throw
	 * a {@link ConflictError}. Only meaningful for files.
	 */
	expected?: Snapshot;
}

/** Options for {@link Backend.delete}. */
export interface DeleteOptions extends PreconditionOptions {
	/**
	 * Only delete a folder if it has no children; otherwise throw a
	 * {@link ConflictError}. Backends check this right before deleting;
	 * where the storage has no atomic "delete if empty", a child created
	 * between that check and the delete is trashed with the folder.
	 */
	onlyIfEmpty?: boolean;
}

/**
 * A single change reported by {@link Backend.changesSince}. A folder change
 * covers its whole subtree: `deleted` of a folder means every descendant is
 * gone, and `moved` of a folder moves every descendant along with it.
 */
export type Change =
	| { type: "changed"; entry: Entry }
	| { type: "deleted"; path: string; kind: EntryKind }
	/** `entry.path` is the new path. */
	| { type: "moved"; from: string; entry: Entry };

/** Result of {@link Backend.changesSince}. */
export type ChangesResult =
	/** All changes since the given cursor, and the cursor to use next time. */
	| { type: "changes"; changes: Change[]; cursor: string }
	/** The cursor is unknown or expired; the engine must do a full listing. */
	| { type: "reset" };

/**
 * A storage backend. Every method rejects with a {@link BackendError}
 * subclass on failure, so the engine can react to the kind of error.
 */
export interface Backend {
	/**
	 * Granularity of reported `mtime` values in milliseconds (e.g. `1000` when
	 * the backend stores seconds). The engine compares mtimes from different
	 * backends with this tolerance.
	 */
	readonly mtimePrecisionMs: number;

	/**
	 * Lists the direct children of a folder (not recursive).
	 * @throws NotFoundError if the folder does not exist.
	 */
	list(folder: string): Promise<Entry[]>;

	/**
	 * Optional fast path: lists every entry below the root, recursively,
	 * excluding the root itself. Use {@link listTree} rather than calling it.
	 */
	listAll?(): Promise<Entry[]>;

	/**
	 * Returns the entry at `path`, or `null` if nothing exists there.
	 * `stat("")` returns the root folder.
	 */
	stat(path: string): Promise<Entry | null>;

	/**
	 * Reads a file's content.
	 * @throws NotFoundError if the file does not exist.
	 */
	read(path: string): Promise<ArrayBuffer>;

	/**
	 * Creates or overwrites a file and returns the resulting entry, with
	 * `mtime` as the backend will report it later (rounded if needed). The
	 * engine stores this returned entry, not the requested `options.mtime`.
	 * The parent folder must already exist.
	 * @throws NotFoundError if the parent folder does not exist.
	 * @throws ConflictError if a folder exists at `path`, or the current state
	 *   does not match `options.expected`.
	 */
	write(path: string, data: ArrayBuffer, options: WriteOptions): Promise<Entry>;

	/**
	 * Creates a folder, including missing parents, and returns its entry.
	 * Succeeds if the folder already exists.
	 * @throws ConflictError if a file exists at `path` or one of its parents.
	 */
	mkdir(path: string): Promise<Entry>;

	/**
	 * Moves a file or folder (with its subtree) and returns the entry at its
	 * new path. The target parent folder must already exist. A rename that
	 * only changes case must succeed, also on case-insensitive storage.
	 * @throws NotFoundError if `from` or the target parent does not exist.
	 * @throws ConflictError if something else already exists at `to`, or
	 *   `from` does not match `options.expected`.
	 */
	rename(
		from: string,
		to: string,
		options?: PreconditionOptions,
	): Promise<Entry>;

	/**
	 * Deletes a file or folder (recursively). Backends must move it to their
	 * trash where one exists rather than deleting it permanently. Resolves if
	 * nothing exists at `path`, so retries and racing deletes are safe.
	 * @throws ConflictError if the file does not match `options.expected`,
	 *   or `options.onlyIfEmpty` is set and the folder has children.
	 */
	delete(path: string, options?: DeleteOptions): Promise<void>;

	/**
	 * Verifies that the backend is reachable and the credentials work.
	 * @throws AuthError, NetworkError, ... describing the problem.
	 */
	checkConnection(): Promise<void>;

	/**
	 * Optional fast path: reports what changed below the root since `cursor`.
	 * With `null`, returns no changes and a cursor for the current state; the
	 * engine calls this before a full listing so nothing made during the
	 * listing is lost. The backend pages internally, returns the cursor only
	 * after consuming everything, and filters out changes outside the root.
	 */
	changesSince?(cursor: string | null): Promise<ChangesResult>;
}

/**
 * Returns whether `current` (from `stat`) satisfies a precondition: `null`
 * requires that nothing exists; a snapshot requires the same `revision` when
 * both have one, otherwise the same `size` and `mtime`.
 */
export function matchesExpected(
	current: Entry | null,
	expected: Expected,
): boolean {
	if (expected === null || current === null) {
		return expected === current;
	}
	if (current.kind !== "file") {
		return false;
	}
	if (expected.revision !== undefined && current.revision !== undefined) {
		return expected.revision === current.revision;
	}
	return expected.size === current.size && expected.mtime === current.mtime;
}

/**
 * Lists every entry below the root, using {@link Backend.listAll} when the
 * backend has it and otherwise walking {@link Backend.list} folder by folder.
 */
export async function listTree(backend: Backend): Promise<Entry[]> {
	if (backend.listAll) {
		return backend.listAll();
	}
	const result: Entry[] = [];
	const folders = [""];
	for (
		let folder = folders.pop();
		folder !== undefined;
		folder = folders.pop()
	) {
		for (const entry of await backend.list(folder)) {
			result.push(entry);
			if (entry.kind === "folder") {
				folders.push(entry.path);
			}
		}
	}
	return result;
}

/** Discriminator for {@link BackendError}. */
export type BackendErrorCode =
	| "not-found"
	| "conflict"
	| "auth"
	| "rate-limit"
	| "network"
	| "invalid-path"
	| "other";

/** Base class of all errors thrown by backends. */
export class BackendError extends Error {
	constructor(
		readonly code: BackendErrorCode,
		message: string,
		options?: { cause?: unknown },
	) {
		super(message);
		this.name = new.target.name;
		if (options?.cause !== undefined) {
			(this as { cause?: unknown }).cause = options.cause;
		}
	}
}

/** The path does not exist. */
export class NotFoundError extends BackendError {
	declare readonly code: "not-found";
	constructor(message: string, options?: { cause?: unknown }) {
		super("not-found", message, options);
	}
}

/** The operation conflicts with the current state (exists, precondition). */
export class ConflictError extends BackendError {
	declare readonly code: "conflict";
	constructor(message: string, options?: { cause?: unknown }) {
		super("conflict", message, options);
	}
}

/** Credentials are missing, invalid or lack permission. */
export class AuthError extends BackendError {
	declare readonly code: "auth";
	constructor(message: string, options?: { cause?: unknown }) {
		super("auth", message, options);
	}
}

/** The backend asked us to slow down. */
export class RateLimitError extends BackendError {
	declare readonly code: "rate-limit";
	constructor(
		message: string,
		/** Suggested wait before retrying, in milliseconds, if known. */
		readonly retryAfterMs?: number,
		options?: { cause?: unknown },
	) {
		super("rate-limit", message, options);
	}
}

/** The backend could not be reached (offline, timeout, server error). */
export class NetworkError extends BackendError {
	declare readonly code: "network";
	constructor(message: string, options?: { cause?: unknown }) {
		super("network", message, options);
	}
}

/** A path is invalid (e.g. contains `..`). */
export class InvalidPathError extends BackendError {
	declare readonly code: "invalid-path";
	constructor(message: string, options?: { cause?: unknown }) {
		super("invalid-path", message, options);
	}
}

/** Any other backend failure. */
export class OtherBackendError extends BackendError {
	declare readonly code: "other";
	constructor(message: string, options?: { cause?: unknown }) {
		super("other", message, options);
	}
}

/**
 * Normalises a vault-relative path: converts to Unicode NFC, collapses
 * repeated slashes, drops `.` segments and leading/trailing slashes.
 * Backslashes are ordinary name characters. The root normalises to `""`.
 * @throws InvalidPathError if the path contains a `..` segment.
 */
export function normalisePath(path: string): string {
	const segments = path
		.normalize("NFC")
		.split("/")
		.filter((s) => s !== "" && s !== ".");
	if (segments.includes("..")) {
		throw new InvalidPathError(`Invalid path (contains ".."): ${path}`);
	}
	return segments.join("/");
}

/**
 * Returns a case-insensitive key for a path, so the engine can detect paths
 * that would collide on case-insensitive storage.
 */
export function pathKey(path: string): string {
	return normalisePath(path).toLowerCase();
}

/** Joins path parts and normalises the result. */
export function joinPath(...parts: string[]): string {
	return normalisePath(parts.join("/"));
}

/** Returns the parent folder of a normalised path (`""` for top level). */
export function parentPath(path: string): string {
	const i = path.lastIndexOf("/");
	return i === -1 ? "" : path.slice(0, i);
}

/** Returns the last segment of a normalised path. */
export function baseName(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}
