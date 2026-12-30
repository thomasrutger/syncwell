/**
 * Sync planning: the three-way diff.
 *
 * {@link planSync} compares the local listing, the remote listing and the
 * last synced state (see `state.ts`) and returns the ordered list of actions
 * that brings both sides in sync. It is a pure function: it performs no I/O
 * and returns the same plan for the same input, whatever the input order.
 *
 * Per file, with "changed" meaning different from the state record:
 *
 * | Local     | Remote    | Action                                  |
 * |-----------|-----------|-----------------------------------------|
 * | changed   | unchanged | upload                                  |
 * | unchanged | changed   | download                                |
 * | changed   | changed   | link if equal hashes, else conflict     |
 * | deleted   | unchanged | delete remotely (to trash)              |
 * | unchanged | deleted   | delete locally (to trash)               |
 * | deleted   | changed   | restore the remote version (download)   |
 * | changed   | deleted   | re-upload the local version             |
 *
 * Without a state record (first sync, or a new file) a file on one side is
 * copied to the other; a file on both sides is linked when its content is
 * known to be identical (see {@link sameContent}) and is a keep-both conflict
 * otherwise, including when equality is uncertain. Two independent edits are
 * only linked when their hashes are equal: equal size and mtime say nothing
 * about two edits. Nothing is ever overwritten or deleted on a guess, and
 * every delete goes to the trash.
 *
 * Folders are not recorded in the state. A folder that exists on one side
 * only is created on the other side, unless the state shows it was synced
 * before (it has recorded descendants) and every entry in it is deleted by
 * this plan: then it was deleted on the other side and is deleted here too,
 * after its children, and only if it is empty by then. Ancestor folders
 * missing from a listing are assumed to exist on that side.
 *
 * Deletions are inferred from absence, so listings must be complete: the
 * engine must abort rather than plan on a listing error, and must pass
 * subtrees it could not list fully as {@link PlanInput.incomplete}.
 *
 * Paths are compared after {@link normalisePath} (so NFC/NFD differences
 * match) and grouped by {@link pathKey}, so names differing only in case are
 * treated as the same file and renamed to agree. Where a side holds several
 * names with the same key, they are matched exactly and at most one name per
 * key is created on a side that may be case-insensitive: every other variant
 * becomes a `name-collision` conflict (a folder's subtree is then skipped).
 */

import {
	baseName,
	type Entry,
	type EntryKind,
	normalisePath,
	parentPath,
	pathKey,
} from "../backends/backend";
import type { FileSnapshot, SyncedFile } from "./state";

/** One of the two sides being synced. */
export type Side = "local" | "remote";

/** Input of {@link planSync}. */
export interface PlanInput {
	/**
	 * Every local entry below the root (e.g. from `listTree`). Must be
	 * complete except for the subtrees in {@link incomplete}: anything
	 * missing that the state records is planned as deleted on this side.
	 */
	local: readonly Entry[];
	/** Every remote entry below the root; complete like {@link local}. */
	remote: readonly Entry[];
	/** The last synced state, e.g. `SyncState.entries()`; empty on first sync. */
	state: Iterable<readonly [string, SyncedFile]>;
	/** `mtimePrecisionMs` of the local backend. */
	localMtimePrecisionMs: number;
	/** `mtimePrecisionMs` of the remote backend. */
	remoteMtimePrecisionMs: number;
	/**
	 * Per side, folders whose subtree was not fully listed (`""` for the
	 * whole side). Absence below them proves nothing: no deletion, restore
	 * or state cleanup is planned from it, and no folder there is deleted.
	 */
	incomplete?: Partial<Record<Side, readonly string[]>>;
}

/**
 * Renames an entry on `side` whose name differs only in case from the other
 * side. A folder rename moves its subtree; later actions use the new paths.
 * The state record, if any, is moved by the `link`/`forget` actions that
 * follow.
 */
export interface RenameAction {
	type: "rename";
	side: Side;
	kind: EntryKind;
	/** Current path (after earlier renames in the plan). */
	from: string;
	/** New path; the `path` used by every later action for this entry. */
	to: string;
	/** The entry as listed, at `from`; usable as precondition. */
	entry: Entry;
}

/** Creates a folder on `side` (it exists on the other side). */
export interface MkdirAction {
	type: "mkdir";
	side: Side;
	path: string;
}

/** Why a file is copied to the other side. */
export type TransferReason =
	/** No state record: the file is new. */
	| "new"
	/** Changed on the source side only. */
	| "changed"
	/** Changed on the source side and deleted on the other: restore it. */
	| "restore";

/**
 * Copies the local file to the remote, then records both entries in the
 * state at `path`.
 */
export interface UploadAction {
	type: "upload";
	path: string;
	reason: TransferReason;
	local: Entry;
	/** Current remote file, the write precondition; `null` = create only. */
	remote: Entry | null;
}

/**
 * Copies the remote file to the local side, then records both entries in the
 * state at `path`.
 */
export interface DownloadAction {
	type: "download";
	path: string;
	reason: TransferReason;
	remote: Entry;
	/** Current local file, the write precondition; `null` = create only. */
	local: Entry | null;
}

/**
 * Both sides hold the same content; only record them in the state at `path`
 * (re-stat a side first if a rename in this plan touched it).
 */
export interface LinkAction {
	type: "link";
	path: string;
	local: Entry;
	remote: Entry;
}

/** Why a conflict was planned. */
export type ConflictReason =
	/** Both sides changed to different (or possibly different) content. */
	| "both-changed"
	/** No state record and the two files are not known to be identical. */
	| "first-sync"
	/** A file on one side and a folder on the other at the same path. */
	| "kind-mismatch"
	/**
	 * Copying the `copySide` entry would put a second name with the same
	 * {@link pathKey} (case or Unicode variant) on the other side.
	 */
	| "name-collision";

/**
 * Keep both versions; never overwrite either. The version on `copySide` is
 * to be saved as a conflict copy, on both sides, under a name the executor
 * builds from `path` plus its own device name and date (for example
 * `note.conflict-<device>-<date>.md`). The other version keeps `path` and is
 * copied to `copySide` if it is missing there. Read entries through their
 * own `path`, which may differ from `path` in case. For `kind-mismatch` the
 * file is the copy and the folder's subtree is left out of this plan; for
 * `name-collision` only the `copySide` entry is set.
 */
export interface ConflictAction {
	type: "conflict";
	path: string;
	reason: ConflictReason;
	copySide: Side;
	local: Entry | null;
	remote: Entry | null;
	/**
	 * Both are files of equal size without comparable hashes, so the content
	 * may be identical: the executor may compare the bytes and record a link
	 * instead of keeping both.
	 */
	mayBeIdentical: boolean;
}

/**
 * Moves a file or folder on `side` to the trash and forgets its state
 * record. Never a permanent delete. A folder is planned for deletion only
 * after all its listed children and carries `onlyIfEmpty`.
 */
export interface DeleteAction {
	type: "delete";
	side: Side;
	kind: EntryKind;
	path: string;
	/** The entry as listed; usable as precondition. */
	entry: Entry;
	trash: true;
	/**
	 * Set for folders: delete only if the folder is empty when the action
	 * runs (unlisted or ignored children may remain); never recursively.
	 */
	onlyIfEmpty: boolean;
}

/** Drops a state record whose path is gone on both sides or superseded. */
export interface ForgetAction {
	type: "forget";
	path: string;
}

/** A single planned step. */
export type PlanAction =
	| RenameAction
	| MkdirAction
	| UploadAction
	| DownloadAction
	| LinkAction
	| ConflictAction
	| DeleteAction
	| ForgetAction;

/**
 * Plans the actions that bring both sides in sync. The result is ordered:
 * renames (parents first), folder creations (parents first), transfers,
 * links and conflicts (by path), deletions (children first), then state
 * cleanups.
 */
export function planSync(input: PlanInput): PlanAction[] {
	return new Planner(input).plan();
}

/**
 * Whether a file differs from its snapshot taken on the same side: by
 * revision when both have one, else by size, then by hash when both have a
 * comparable one, else by mtime beyond the side's precision.
 */
export function fileChanged(
	entry: Entry,
	snapshot: FileSnapshot,
	mtimePrecisionMs: number,
): boolean {
	if (entry.revision !== undefined && snapshot.revision !== undefined) {
		return entry.revision !== snapshot.revision;
	}
	if (entry.size !== snapshot.size) return true;
	if (comparableHashes(entry.hash, snapshot.hash)) {
		return entry.hash !== snapshot.hash;
	}
	return (
		Math.abs(entry.mtime - snapshot.mtime) >= Math.max(1, mtimePrecisionMs)
	);
}

/**
 * Whether a local and a remote file are known to hold the same content: same
 * size and, when both have a hash of the same algorithm, the same hash, else
 * mtimes equal within the coarser precision. `false` means different or
 * uncertain.
 */
export function sameContent(
	local: Entry,
	remote: Entry,
	localMtimePrecisionMs: number,
	remoteMtimePrecisionMs: number,
): boolean {
	if (local.size !== remote.size) return false;
	if (comparableHashes(local.hash, remote.hash)) {
		return local.hash === remote.hash;
	}
	const tolerance = Math.max(1, localMtimePrecisionMs, remoteMtimePrecisionMs);
	return Math.abs(local.mtime - remote.mtime) < tolerance;
}

/**
 * Whether two files both carry comparable hashes that are equal. The only
 * proof of equality for two files that both changed since the last sync.
 */
export function equalHashes(local: Entry, remote: Entry): boolean {
	return (
		local.size === remote.size &&
		comparableHashes(local.hash, remote.hash) &&
		local.hash === remote.hash
	);
}

function comparableHashes(a?: string, b?: string): boolean {
	return (
		a !== undefined && b !== undefined && hashAlgorithm(a) === hashAlgorithm(b)
	);
}

function hashAlgorithm(hash: string): string {
	const i = hash.indexOf(":");
	return i === -1 ? "" : hash.slice(0, i);
}

const SIDES: readonly Side[] = ["local", "remote"];

function otherSide(side: Side): Side {
	return side === "local" ? "remote" : "local";
}

function childPath(parent: string, name: string): string {
	return parent === "" ? name : `${parent}/${name}`;
}

function compare(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

interface StateRecord {
	path: string;
	file: SyncedFile;
}

interface Group {
	local: Entry[];
	remote: Entry[];
	state: StateRecord[];
}

/** A folder that exists on one side only; decided after all files. */
interface PendingFolder {
	key: string;
	path: string;
	side: Side;
	entry: Entry;
}

type PerSide<T> = Record<Side, T>;

/** Collision tracking for a key with several names (see `planExact`). */
interface NameClaims {
	/** Whether creating the path on `side` would add a second name there. */
	collides(side: Side): boolean;
	/** Records that the plan creates the path on `side`. */
	claim(side: Side): void;
}

class Planner {
	private readonly precision: PerSide<number>;
	private readonly groups = new Map<string, Group>();
	/** Keys of the ancestor folders of state paths. */
	private readonly stateFolderKeys = new Set<string>();
	/** Recorded name of each state path and ancestor folder, by key. */
	private readonly stateNames = new Map<string, string>();
	private readonly actions: PlanAction[] = [];
	/** Original folder path -> new path, for folders renamed in this plan. */
	private readonly moved: PerSide<Map<string, string>> = {
		local: new Map(),
		remote: new Map(),
	};
	/** Paths (after renames) whose subtree is left out of this plan. */
	private readonly skipped = new Set<string>();
	/** Paths (after renames) of every entry that stays, unless deleted. */
	private readonly present: PerSide<string[]> = { local: [], remote: [] };
	private readonly deleted: PerSide<Set<string>> = {
		local: new Set(),
		remote: new Set(),
	};
	private readonly pendingFolders: PendingFolder[] = [];
	/** Keys of the subtrees that were not fully listed, per side. */
	private readonly incomplete: PerSide<string[]>;

	constructor(input: PlanInput) {
		this.precision = {
			local: Math.max(1, input.localMtimePrecisionMs),
			remote: Math.max(1, input.remoteMtimePrecisionMs),
		};
		this.incomplete = {
			local: (input.incomplete?.local ?? []).map(pathKey),
			remote: (input.incomplete?.remote ?? []).map(pathKey),
		};
		for (const side of SIDES) this.addEntries(side, input[side]);
		this.addState(input.state);
	}

	plan(): PlanAction[] {
		const keys = [...this.groups.keys()].sort(compare);
		for (const key of keys) {
			// Parents sort before their children, so folder renames and skips
			// are known before the entries inside them.
			this.planGroup(key, this.groups.get(key) as Group);
		}
		this.planFolders();
		return this.actions.sort(compareActions);
	}

	private group(key: string): Group {
		let group = this.groups.get(key);
		if (!group) {
			group = { local: [], remote: [], state: [] };
			this.groups.set(key, group);
		}
		return group;
	}

	private addEntries(side: Side, entries: readonly Entry[]): void {
		const seen = new Set<string>();
		const sorted = [...entries].sort((a, b) => compare(a.path, b.path));
		for (const entry of sorted) {
			const path = normalisePath(entry.path);
			if (path === "") continue;
			if (seen.has(path)) {
				// Another name normalising to the same path; it cannot be
				// addressed through the backend, so report it and leave it.
				this.conflict(
					path,
					"name-collision",
					side,
					side === "local" ? entry : null,
					side === "remote" ? entry : null,
				);
				this.present[side].push(path);
				continue;
			}
			seen.add(path);
			this.group(pathKey(path))[side].push({ ...entry, path });
		}
		// A listed entry proves its ancestors exist, even if unlisted.
		for (const path of [...seen]) {
			for (
				let p = parentPath(path);
				p !== "" && !seen.has(p);
				p = parentPath(p)
			) {
				seen.add(p);
				this.group(pathKey(p))[side].push({
					path: p,
					kind: "folder",
					size: 0,
					mtime: 0,
				});
			}
		}
	}

	/** Whether absence of `path` on `side` proves nothing (not fully listed). */
	private unknown(side: Side, path: string): boolean {
		const key = pathKey(path);
		return this.incomplete[side].some(
			(prefix) =>
				prefix === "" || key === prefix || key.startsWith(`${prefix}/`),
		);
	}

	private unknownEither(path: string): boolean {
		return this.unknown("local", path) || this.unknown("remote", path);
	}

	private addState(state: Iterable<readonly [string, SyncedFile]>): void {
		const records = [...state]
			.map(([path, file]) => ({ path: normalisePath(path), file }))
			.filter((r) => r.path !== "")
			.sort((a, b) => compare(a.path, b.path));
		for (const record of records) {
			const key = pathKey(record.path);
			this.group(key).state.push(record);
			for (let p = record.path; p !== ""; p = parentPath(p)) {
				const k = pathKey(p);
				if (p !== record.path) this.stateFolderKeys.add(k);
				if (!this.stateNames.has(k)) this.stateNames.set(k, p);
			}
		}
	}

	/** Path of an entry after the folder renames planned so far. */
	private effective(side: Side, path: string): string {
		for (let p = parentPath(path); p !== ""; p = parentPath(p)) {
			const to = this.moved[side].get(p);
			if (to !== undefined) return to + path.slice(p.length);
		}
		return path;
	}

	private isSkipped(path: string): boolean {
		for (let p = parentPath(path); p !== ""; p = parentPath(p)) {
			if (this.skipped.has(p)) return true;
		}
		return false;
	}

	private planGroup(key: string, group: Group): void {
		const lists: PerSide<Entry[]> = { local: [], remote: [] };
		let anySkipped = false;
		for (const side of SIDES) {
			for (const original of group[side]) {
				const entry = {
					...original,
					path: this.effective(side, original.path),
				};
				if (this.isSkipped(entry.path)) {
					this.present[side].push(entry.path);
					anySkipped = true;
				} else {
					lists[side].push(entry);
				}
			}
		}
		const states = group.state.filter((r) => !this.isSkipped(r.path));
		anySkipped ||= states.length < group.state.length;
		const parents = new Set(
			[...lists.local, ...lists.remote].map((e) => parentPath(e.path)),
		);
		if (
			!anySkipped &&
			lists.local.length <= 1 &&
			lists.remote.length <= 1 &&
			states.length <= 1 &&
			parents.size <= 1
		) {
			this.planUnified(key, group, lists.local[0], lists.remote[0], states[0]);
		} else {
			this.planExact(key, lists, states);
		}
	}

	/** At most one entry per side and one record: case variants are merged. */
	private planUnified(
		key: string,
		group: Group,
		local: Entry | undefined,
		remote: Entry | undefined,
		state: StateRecord | undefined,
	): void {
		const any = local ?? remote;
		if (!any) {
			if (state && !this.unknownEither(state.path)) this.forget(state.path);
			return;
		}
		const localName = local && baseName(local.path);
		const remoteName = remote && baseName(remote.path);
		const stateName = this.stateNames.get(key);
		const name =
			localName === undefined
				? (remoteName as string)
				: remoteName === undefined ||
						stateName === undefined ||
						baseName(stateName) !== localName
					? localName
					: remoteName;
		const target = childPath(parentPath(any.path), name);

		if (local && remote && local.kind !== remote.kind) {
			this.kindMismatch(target, local, remote);
			return;
		}

		const entries: PerSide<Entry | undefined> = { local, remote };
		for (const side of SIDES) {
			const entry = entries[side];
			if (!entry) continue;
			if (entry.path !== target) {
				this.actions.push({
					type: "rename",
					side,
					kind: entry.kind,
					from: entry.path,
					to: target,
					entry,
				});
				if (entry.kind === "folder") {
					this.moved[side].set((group[side][0] as Entry).path, target);
				}
				entries[side] = { ...entry, path: target };
			}
		}
		this.planPair(key, target, entries.local, entries.remote, state);
	}

	/**
	 * Several names share the key: match exact paths, never merge them. Each
	 * side may be case-insensitive, so at most one name per key is created
	 * where none exists: the one with a state record, else the first in
	 * path order. Every other variant becomes a `name-collision` conflict.
	 */
	private planExact(
		key: string,
		lists: PerSide<Entry[]>,
		states: StateRecord[],
	): void {
		const claimed: PerSide<Set<string>> = {
			local: new Set(lists.local.map((e) => e.path)),
			remote: new Set(lists.remote.map((e) => e.path)),
		};
		const recorded = new Set(states.map((r) => r.path));
		const paths = [
			...new Set([...claimed.local, ...claimed.remote, ...recorded]),
		].sort(
			(a, b) =>
				Number(recorded.has(b)) - Number(recorded.has(a)) || compare(a, b),
		);
		for (const path of paths) {
			const local = lists.local.find((e) => e.path === path);
			const remote = lists.remote.find((e) => e.path === path);
			const state = states.find((r) => r.path === path);
			this.planPair(key, path, local, remote, state, {
				collides: (side) => [...claimed[side]].some((p) => p !== path),
				claim: (side) => claimed[side].add(path),
			});
		}
	}

	/**
	 * Plans one path whose entries already sit at `path`. `claims` is set
	 * when other names share the key.
	 */
	private planPair(
		key: string,
		path: string,
		local: Entry | undefined,
		remote: Entry | undefined,
		state: StateRecord | undefined,
		claims?: NameClaims,
	): void {
		const any = local ?? remote;
		if (!any) {
			if (state && !this.unknownEither(state.path)) this.forget(state.path);
			return;
		}
		if (local && remote && local.kind !== remote.kind) {
			this.kindMismatch(path, local, remote);
			return;
		}
		if (any.kind === "folder") {
			if (state) this.forget(state.path);
			if (local && remote) {
				this.present.local.push(path);
				this.present.remote.push(path);
				return;
			}
			const side: Side = local ? "local" : "remote";
			if (claims?.collides(otherSide(side))) {
				this.conflict(
					path,
					"name-collision",
					side,
					local ?? null,
					remote ?? null,
				);
				this.skipped.add(path);
				this.present[side].push(path);
				return;
			}
			claims?.claim(otherSide(side));
			this.pendingFolders.push({ key, path, side, entry: any });
			return;
		}

		if (local) this.present.local.push(path);
		if (remote) this.present.remote.push(path);
		const missing: Side = local ? "remote" : "local";
		if (state && !(local && remote) && this.unknown(missing, path)) {
			// Not listed on a side that was not fully listed: maybe not gone.
			return;
		}
		let action = this.planFile(path, local, remote, state?.file);
		if (action?.type === "upload" || action?.type === "download") {
			const to: Side = action.type === "upload" ? "remote" : "local";
			const creates = claims && !entryOn(to, local, remote);
			if (creates && !claims.collides(to)) {
				claims.claim(to);
			} else if (creates) {
				const from = otherSide(to);
				action = conflictAction(
					path,
					"name-collision",
					from,
					from === "local" ? (local ?? null) : null,
					from === "remote" ? (remote ?? null) : null,
				);
			}
		}
		if (!action && state && state.path !== path && local && remote) {
			action = { type: "link", path, local, remote };
		}
		if (action) {
			this.actions.push(action);
			if (action.type === "delete") this.deleted[action.side].add(path);
		}
		if (state && state.path !== path) this.forget(state.path);
	}

	/** The README table, for one file path. */
	private planFile(
		path: string,
		local: Entry | undefined,
		remote: Entry | undefined,
		state: SyncedFile | undefined,
	): PlanAction | undefined {
		if (!state) {
			if (local && remote) {
				return this.same(local, remote)
					? { type: "link", path, local, remote }
					: conflictAction(path, "first-sync", "local", local, remote);
			}
			if (local)
				return { type: "upload", path, reason: "new", local, remote: null };
			if (remote)
				return { type: "download", path, reason: "new", remote, local: null };
			return undefined;
		}
		const localChanged =
			local && fileChanged(local, state.local, this.precision.local);
		const remoteChanged =
			remote && fileChanged(remote, state.remote, this.precision.remote);
		if (local && remote) {
			if (!localChanged && !remoteChanged) return undefined;
			if (!remoteChanged)
				return { type: "upload", path, reason: "changed", local, remote };
			if (!localChanged)
				return { type: "download", path, reason: "changed", remote, local };
			// Matching size and mtime prove nothing about two independent edits.
			return equalHashes(local, remote)
				? { type: "link", path, local, remote }
				: conflictAction(path, "both-changed", "local", local, remote);
		}
		if (local) {
			return localChanged
				? { type: "upload", path, reason: "restore", local, remote: null }
				: deleteAction("local", local);
		}
		if (remote) {
			return remoteChanged
				? { type: "download", path, reason: "restore", remote, local: null }
				: deleteAction("remote", remote);
		}
		return undefined;
	}

	private same(local: Entry, remote: Entry): boolean {
		return sameContent(
			local,
			remote,
			this.precision.local,
			this.precision.remote,
		);
	}

	private kindMismatch(path: string, local: Entry, remote: Entry): void {
		const copySide: Side = local.kind === "file" ? "local" : "remote";
		this.conflict(path, "kind-mismatch", copySide, local, remote);
		this.skipped.add(local.kind === "folder" ? local.path : remote.path);
		this.present.local.push(local.path);
		this.present.remote.push(remote.path);
	}

	/** Creates or deletes one-sided folders, deepest first. */
	private planFolders(): void {
		const alive: PerSide<Map<string, number>> = {
			local: new Map(),
			remote: new Map(),
		};
		const markAlive = (side: Side, path: string) => {
			for (let p = parentPath(path); p !== ""; p = parentPath(p)) {
				alive[side].set(p, (alive[side].get(p) ?? 0) + 1);
			}
		};
		for (const side of SIDES) {
			for (const path of this.present[side]) {
				if (!this.deleted[side].has(path)) markAlive(side, path);
			}
		}
		const folders = [...this.pendingFolders].sort((a, b) =>
			compare(b.path, a.path),
		);
		for (const folder of folders) {
			const { side, path } = folder;
			const syncedBefore = this.stateFolderKeys.has(folder.key);
			if (syncedBefore && !alive[side].has(path) && !this.unknownEither(path)) {
				this.actions.push(deleteAction(side, folder.entry));
			} else {
				this.actions.push({ type: "mkdir", side: otherSide(side), path });
				markAlive(side, path);
			}
		}
	}

	private conflict(
		path: string,
		reason: ConflictReason,
		copySide: Side,
		local: Entry | null,
		remote: Entry | null,
	): void {
		this.actions.push(conflictAction(path, reason, copySide, local, remote));
	}

	private forget(path: string): void {
		this.actions.push({ type: "forget", path });
	}
}

function entryOn(side: Side, local?: Entry, remote?: Entry): Entry | undefined {
	return side === "local" ? local : remote;
}

function conflictAction(
	path: string,
	reason: ConflictReason,
	copySide: Side,
	local: Entry | null,
	remote: Entry | null,
): ConflictAction {
	const mayBeIdentical =
		local?.kind === "file" &&
		remote?.kind === "file" &&
		local.size === remote.size &&
		!comparableHashes(local.hash, remote.hash);
	return {
		type: "conflict",
		path,
		reason,
		copySide,
		local,
		remote,
		mayBeIdentical,
	};
}

function deleteAction(side: Side, entry: Entry): DeleteAction {
	return {
		type: "delete",
		side,
		kind: entry.kind,
		path: entry.path,
		entry,
		trash: true,
		onlyIfEmpty: entry.kind === "folder",
	};
}

const RANK: Record<PlanAction["type"], number> = {
	rename: 0,
	mkdir: 1,
	upload: 2,
	download: 2,
	link: 2,
	conflict: 2,
	delete: 3,
	forget: 4,
};

function actionPath(action: PlanAction): string {
	return action.type === "rename" ? action.to : action.path;
}

function compareActions(a: PlanAction, b: PlanAction): number {
	const rank = RANK[a.type] - RANK[b.type];
	if (rank !== 0) return rank;
	// Deletions run children first: reverse path order puts "a/b" before "a".
	const byPath =
		a.type === "delete"
			? compare(actionPath(b), actionPath(a))
			: compare(actionPath(a), actionPath(b));
	if (byPath !== 0) return byPath;
	const sideA = "side" in a ? a.side : "";
	const sideB = "side" in b ? b.side : "";
	return compare(sideA, sideB) || compare(a.type, b.type);
}
