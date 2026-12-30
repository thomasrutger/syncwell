/**
 * The storage backend interface.
 *
 * The sync engine only talks to storage through {@link Backend}. Remote
 * services (kDrive, ...), the local vault and the in-memory test backend all
 * implement it, so nothing here may depend on a particular storage service.
 *
 * All paths are vault-relative and normalised with {@link normalisePath}:
 * `/`-separated, Unicode NFC, no leading or trailing slash. The root folder is
 * the empty string `""`.
 */

/** Whether an entry is a file or a folder. */
export type EntryKind = "file" | "folder";

/** A file or folder as seen by a backend. */
export interface Entry {
	/** Normalised vault-relative path. */
	path: string;
	kind: EntryKind;
	/** Size in bytes; `0` for folders. */
	size: number;
	/** Last modification time in milliseconds since the Unix epoch. */
	mtime: number;
	/**
	 * Backend-specific revision or etag that changes whenever the content
	 * changes. Omitted when the backend has none.
	 */
	revision?: string;
	/** Content hash, if the backend provides one (e.g. `"sha256:..."`). */
	hash?: string;
	/** Backend-specific identifier (e.g. a kDrive file id), if any. */
	id?: string;
}

/** Options for {@link Backend.write}. */
export interface WriteOptions {
	/** Modification time to record, in milliseconds since the Unix epoch. */
	mtime: number;
	/**
	 * Only overwrite if the current revision equals this value; otherwise
	 * throw a {@link ConflictError}. Ignored by backends without revisions.
	 */
	expectedRevision?: string;
}

/** A single change reported by {@link Backend.changesSince}. */
export type Change =
	| { type: "changed"; entry: Entry }
	| { type: "deleted"; path: string; kind: EntryKind };

/** Result of {@link Backend.changesSince}. */
export type ChangesResult =
	/** The changes since the given cursor, and the cursor to use next time. */
	| { type: "changes"; changes: Change[]; cursor: string }
	/** The cursor is unknown or expired; the engine must do a full listing. */
	| { type: "reset" };

/**
 * A storage backend. Every method rejects with a {@link BackendError}
 * subclass on failure, so the engine can react to the kind of error.
 */
export interface Backend {
	/**
	 * Lists the direct children of a folder (not recursive).
	 * @throws NotFoundError if the folder does not exist.
	 */
	list(folder: string): Promise<Entry[]>;

	/** Returns the entry at `path`, or `null` if nothing exists there. */
	stat(path: string): Promise<Entry | null>;

	/**
	 * Reads a file's content.
	 * @throws NotFoundError if the file does not exist.
	 */
	read(path: string): Promise<ArrayBuffer>;

	/**
	 * Creates or overwrites a file and returns the resulting entry. The parent
	 * folder must already exist.
	 * @throws NotFoundError if the parent folder does not exist.
	 * @throws ConflictError if a folder exists at `path`, or the current
	 *   revision does not match `options.expectedRevision`.
	 */
	write(path: string, data: ArrayBuffer, options: WriteOptions): Promise<Entry>;

	/**
	 * Creates a folder, including missing parents, and returns its entry.
	 * Succeeds if the folder already exists.
	 * @throws ConflictError if a file exists at `path` or one of its parents.
	 */
	mkdir(path: string): Promise<Entry>;

	/**
	 * Moves a file or folder and returns the entry at its new path. The target
	 * parent folder must already exist.
	 * @throws NotFoundError if `from` or the target parent does not exist.
	 * @throws ConflictError if something already exists at `to`.
	 */
	rename(from: string, to: string): Promise<Entry>;

	/**
	 * Deletes a file or folder (recursively). Backends must move it to their
	 * trash where one exists rather than deleting it permanently.
	 * @throws NotFoundError if nothing exists at `path`.
	 */
	delete(path: string): Promise<void>;

	/**
	 * Verifies that the backend is reachable and the credentials work.
	 * @throws AuthError, NetworkError, ... describing the problem.
	 */
	checkConnection(): Promise<void>;

	/**
	 * Optional fast path: reports what changed since `cursor`. With `null`,
	 * returns no changes and a cursor for the current state.
	 */
	changesSince?(cursor: string | null): Promise<ChangesResult>;
}

/** Discriminator for {@link BackendError}. */
export type BackendErrorCode =
	"not-found" | "conflict" | "auth" | "rate-limit" | "network" | "other";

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

/** The operation conflicts with the current state (exists, wrong revision). */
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
 * The root folder normalises to `""`.
 * @throws Error if the path contains a `..` segment.
 */
export function normalisePath(path: string): string {
	const segments = path
		.normalize("NFC")
		.split("/")
		.filter((s) => s !== "" && s !== ".");
	if (segments.includes("..")) {
		throw new Error(`Invalid path (contains ".."): ${path}`);
	}
	return segments.join("/");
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
