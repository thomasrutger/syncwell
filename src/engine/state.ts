/**
 * The sync state store: the last synced state of every file.
 *
 * For each path it remembers what the local and the remote file looked like
 * right after they were last brought in sync. Comparing the current files
 * against this record is what lets the engine tell "deleted here" from "new
 * there", and the stored snapshots are passed to backends as `expected`
 * preconditions.
 *
 * State is per vault (it lives in the plugin's own folder inside the vault,
 * which ignore rules exclude from sync) and per remote target (the file
 * records a target identity; state recorded for another target is ignored).
 *
 * Only one remote target is kept per vault: switching the target discards the
 * old target's state, so switching back is a first sync again.
 *
 * Safety rule: whenever the stored state cannot be trusted (missing, corrupt,
 * older schema, other target) the store starts empty. An empty state means
 * "first sync" (every path is new on both sides), never "everything was
 * deleted", so a lost state file can cause conflicts but not data loss.
 * State written by a newer plugin version is neither used nor overwritten:
 * loading it throws {@link StateVersionError}.
 */

import type { DataAdapter } from "obsidian";
import type { Entry, Snapshot } from "../backends/backend";

/** Current schema version of the persisted state. */
export const STATE_SCHEMA_VERSION = 1;

/** File name of the state in the plugin's folder. */
export const STATE_FILE_NAME = "state.json";

/** Suffix of the temporary file written while saving the state. */
export const STATE_TMP_SUFFIX = ".tmp";

/** Path of the state file in the plugin's folder (`manifest.dir`). */
export function statePath(pluginDir: string): string {
	return `${pluginDir}/${STATE_FILE_NAME}`;
}

/**
 * Every file the state store may create in the plugin's folder. These must
 * never be synced, so ignore rules should exclude them.
 */
export function stateFilePaths(pluginDir: string): string[] {
	const path = statePath(pluginDir);
	return [path, `${path}${STATE_TMP_SUFFIX}`];
}

/**
 * The state file was written by a newer plugin version with a schema this
 * version does not understand. The engine must not sync (and must not save
 * state) until the plugin is updated.
 */
export class StateVersionError extends Error {
	constructor(readonly version: number) {
		super(
			`Sync state has schema version ${version}, newer than supported version ${STATE_SCHEMA_VERSION}; update Syncwell.`,
		);
		this.name = "StateVersionError";
	}
}

/**
 * What the engine remembers about one side of a file: enough to evaluate
 * "unchanged since last sync" and to build an `expected` precondition.
 */
export interface FileSnapshot extends Snapshot {
	/** Content hash, if the backend reported one. */
	hash?: string;
	/** Backend-specific identifier (e.g. a kDrive file id), if any. */
	id?: string;
}

/** The last synced state of one file. */
export interface SyncedFile {
	local: FileSnapshot;
	remote: FileSnapshot;
}

/** The persisted form of the whole store. */
export interface StateData {
	version: typeof STATE_SCHEMA_VERSION;
	/** Identity of the remote target this state belongs to. */
	target: string;
	/** Cursor for {@link Backend.changesSince}, if the backend supports it. */
	cursor?: string;
	/** Synced files by normalised vault-relative path. */
	files: Record<string, SyncedFile>;
}

/** Why {@link SyncState.load} started with an empty state, if it did. */
export type EmptyStateReason =
	"missing" | "corrupt" | "old-version" | "other-target";

/** Loads and saves the state as an opaque JSON string. */
export interface StatePersistence {
	/** Returns the saved string, or `null` if nothing was saved yet. */
	load(): Promise<string | null>;
	/** Replaces the saved string; must never leave a half-written result. */
	save(data: string): Promise<void>;
}

/** Takes the parts of an {@link Entry} worth remembering. */
export function snapshotOf(entry: Entry): FileSnapshot {
	const snapshot: FileSnapshot = { size: entry.size, mtime: entry.mtime };
	if (entry.revision !== undefined) snapshot.revision = entry.revision;
	if (entry.hash !== undefined) snapshot.hash = entry.hash;
	if (entry.id !== undefined) snapshot.id = entry.id;
	return snapshot;
}

/** Options for {@link SyncState}. */
export interface SyncStateOptions {
	/**
	 * Save automatically after this many changes (default 50). See
	 * {@link SyncState.set} for the trade-off.
	 */
	flushEvery?: number;
}

/**
 * In-memory sync state backed by a {@link StatePersistence}.
 *
 * Updates are per file: the engine calls {@link set} or {@link delete} right
 * after each completed action. Changes are saved every `flushEvery` changes
 * and on {@link flush}, which the engine must call at the end of a sync.
 *
 * Trade-off: saving after every action would rewrite the whole file each
 * time (slow for large vaults, wearing on mobile storage), while saving only
 * at the end would lose all progress of an interrupted sync. With periodic
 * saving, an interruption loses at most the last `flushEvery - 1` changes.
 * After resuming, those paths still have their previous record (or none, if
 * they are new). The completed actions then look like changes since that
 * record and are evaluated again under the usual rules: equal files are
 * simply recorded again, differing ones become a keep-both conflict or a
 * restore, and nothing is deleted.
 */
export class SyncState {
	private files: Map<string, SyncedFile>;
	private cursorValue: string | undefined;
	private pending = 0;
	private saving: Promise<void> = Promise.resolve();
	private readonly flushEvery: number;

	private constructor(
		private readonly persistence: StatePersistence,
		readonly target: string,
		data: StateData | null,
		/** Why the state started empty, or `null` if it was loaded. */
		readonly emptyReason: EmptyStateReason | null,
		options: SyncStateOptions,
	) {
		this.files = new Map(Object.entries(data?.files ?? {}));
		this.cursorValue = data?.cursor;
		this.flushEvery = Math.max(1, options.flushEvery ?? 50);
	}

	/**
	 * Loads the state for `target`. A missing, corrupt or unsupported file,
	 * or one recorded for another target, yields an empty state (see
	 * {@link emptyReason}). Errors reading the file are propagated, so a sync
	 * never runs on state that merely could not be read.
	 * @throws StateVersionError if the state has a newer schema version.
	 */
	static async load(
		persistence: StatePersistence,
		target: string,
		options: SyncStateOptions = {},
	): Promise<SyncState> {
		const raw = await persistence.load();
		const parsed = parseState(raw, target);
		return "data" in parsed
			? new SyncState(persistence, target, parsed.data, null, options)
			: new SyncState(persistence, target, null, parsed.reason, options);
	}

	/** Whether there is no recorded state at all (a first sync). */
	get isEmpty(): boolean {
		return this.files.size === 0;
	}

	/** The last synced state of `path`, if any. */
	get(path: string): SyncedFile | undefined {
		return this.files.get(path);
	}

	/** All recorded paths with their state. */
	entries(): IterableIterator<[string, SyncedFile]> {
		return this.files.entries();
	}

	/** Records `path` as synced; may trigger a save. */
	async set(path: string, file: SyncedFile): Promise<void> {
		this.files.set(path, {
			local: { ...file.local },
			remote: { ...file.remote },
		});
		await this.changed();
	}

	/** Forgets `path` (deleted on both sides); may trigger a save. */
	async delete(path: string): Promise<void> {
		if (this.files.delete(path)) {
			await this.changed();
		}
	}

	/** The {@link Backend.changesSince} cursor, if one was stored. */
	get cursor(): string | undefined {
		return this.cursorValue;
	}

	/**
	 * Stores the next cursor, or `undefined` to force a full listing. Only
	 * set it once the changes it covers are recorded. Saved with the next
	 * flush.
	 */
	setCursor(cursor: string | undefined): void {
		if (cursor !== this.cursorValue) {
			this.cursorValue = cursor;
			this.pending++;
		}
	}

	/** Saves any unsaved changes. Concurrent calls are serialised. */
	flush(): Promise<void> {
		this.saving = this.saving
			.catch(() => {})
			.then(async () => {
				if (this.pending === 0) return;
				const count = this.pending;
				await this.persistence.save(JSON.stringify(this.toData()));
				this.pending -= count;
			});
		return this.saving;
	}

	/** The state in its persisted form. */
	toData(): StateData {
		// A prototype-less object, so a path like "__proto__" is stored as-is.
		const files: Record<string, SyncedFile> = Object.create(null);
		for (const [path, file] of this.files) files[path] = file;
		const data: StateData = {
			version: STATE_SCHEMA_VERSION,
			target: this.target,
			files,
		};
		if (this.cursorValue !== undefined) data.cursor = this.cursorValue;
		return data;
	}

	private async changed(): Promise<void> {
		this.pending++;
		if (this.pending >= this.flushEvery) {
			await this.flush();
		}
	}
}

type ParseResult = { data: StateData } | { reason: EmptyStateReason };

function parseState(raw: string | null, target: string): ParseResult {
	if (raw === null) return { reason: "missing" };
	const checked = checkState(raw);
	if ("newerVersion" in checked) {
		throw new StateVersionError(checked.newerVersion);
	}
	if ("data" in checked && checked.data.target !== target) {
		return { reason: "other-target" };
	}
	return checked;
}

/**
 * Whether `raw` is a complete state file: valid JSON with a known schema
 * version and a valid structure, or one with a newer version (whose
 * structure this version cannot check). Used before promoting a temp file.
 */
function isCompleteState(raw: string): boolean {
	const checked = checkState(raw);
	return !("reason" in checked) || checked.reason !== "corrupt";
}

/** Validates a state file regardless of its target. */
function checkState(
	raw: string,
):
	| { data: StateData }
	| { reason: "corrupt" | "old-version" }
	| { newerVersion: number } {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return { reason: "corrupt" };
	}
	if (!isRecord(value)) return { reason: "corrupt" };
	if (value.version !== STATE_SCHEMA_VERSION) {
		if (!Number.isInteger(value.version)) return { reason: "corrupt" };
		if ((value.version as number) > STATE_SCHEMA_VERSION) {
			return { newerVersion: value.version as number };
		}
		return { reason: "old-version" };
	}
	if (typeof value.target !== "string") return { reason: "corrupt" };
	if (value.cursor !== undefined && typeof value.cursor !== "string") {
		return { reason: "corrupt" };
	}
	const files = value.files;
	if (!isRecord(files)) return { reason: "corrupt" };
	for (const file of Object.values(files)) {
		if (
			!isRecord(file) ||
			!isSnapshot(file.local) ||
			!isSnapshot(file.remote)
		) {
			return { reason: "corrupt" };
		}
	}
	return { data: value as unknown as StateData };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSnapshot(value: unknown): value is FileSnapshot {
	return (
		isRecord(value) &&
		Number.isFinite(value.size) &&
		Number.isFinite(value.mtime) &&
		optionalString(value.revision) &&
		optionalString(value.hash) &&
		optionalString(value.id)
	);
}

function optionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}

/** The parts of Obsidian's {@link DataAdapter} used for persistence. */
export type StateAdapter = Pick<
	DataAdapter,
	"exists" | "read" | "write" | "remove" | "rename"
>;

/**
 * Persists the state as a JSON file through Obsidian's {@link DataAdapter},
 * normally at {@link statePath}`(manifest.dir)`.
 *
 * Saving writes `<path>.tmp` first and then renames it over `<path>`, so a
 * crash never leaves a half-written state file. Obsidian's rename refuses to
 * overwrite, so the old file is removed just before the rename; if a crash
 * hits that gap, {@link load} promotes the temporary file to `<path>`, so a
 * later interrupted save cannot destroy it. A temporary file that is not a
 * complete state (an interrupted first save) is returned as-is, loads as
 * corrupt, and is replaced by the next save.
 */
export class AdapterStatePersistence implements StatePersistence {
	private readonly tmpPath: string;

	constructor(
		private readonly adapter: StateAdapter,
		readonly path: string,
	) {
		this.tmpPath = `${path}${STATE_TMP_SUFFIX}`;
	}

	async load(): Promise<string | null> {
		if (await this.adapter.exists(this.path)) {
			return this.adapter.read(this.path);
		}
		if (await this.adapter.exists(this.tmpPath)) {
			const raw = await this.adapter.read(this.tmpPath);
			if (isCompleteState(raw)) {
				await this.adapter.rename(this.tmpPath, this.path);
			}
			return raw;
		}
		return null;
	}

	async save(data: string): Promise<void> {
		await this.adapter.write(this.tmpPath, data);
		if (await this.adapter.exists(this.path)) {
			await this.adapter.remove(this.path);
		}
		await this.adapter.rename(this.tmpPath, this.path);
	}
}
