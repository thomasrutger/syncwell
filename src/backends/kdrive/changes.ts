import { type EntryKind, normalisePath } from "../backend";
import type { KDriveActivity } from "./client";

/**
 * Helpers for `KDriveBackend.changesSince`, which is built on the kDrive
 * activity log. Activities only say *which* paths were touched; the backend
 * then looks at the current state of each touched path, so every reported
 * change is true at the time it is reported. Anything the log cannot
 * describe reliably makes the backend ask for a full listing instead.
 *
 * Unverified against the live API (the published v3 spec is incomplete):
 * - the `from_date` query parameter (seconds), taken from Infomaniak's own
 *   kDrive apps. The spec lists `from`, whose unit it does not define; a
 *   timestamp sent as `from` could filter out everything if it meant
 *   something else, so it is not sent. If `from_date` is ignored, the whole
 *   log is read (activities before the cursor are dropped), which is safe
 *   but slow, and resets once it exceeds {@link MAX_ACTIVITIES};
 * - the format of `new_path`/`old_path` (`/<drive path>`). Paths of live
 *   items are checked against their ids, so a different format resets.
 *   Deleted items cannot be checked, so a drive-root remote folder (where a
 *   wrong prefix would still look in scope) always resets until #23;
 * - the delay before an activity becomes visible ({@link ACTIVITY_OVERLAP_S}).
 */

/**
 * How far back (seconds) each request re-reads the log, in case an
 * activity is recorded with a timestamp slightly before the moment it
 * becomes visible. Activities already seen are skipped by id.
 */
export const ACTIVITY_OVERLAP_S = 300;

/**
 * Oldest cursor accepted (seconds). kDrive does not document how long it
 * keeps activities, so older cursors need a full listing.
 */
export const MAX_CURSOR_AGE_S = 7 * 24 * 3600;

/** More activities than this in one request need a full listing. */
export const MAX_ACTIVITIES = 20_000;

/**
 * Most activity ids kept in a cursor (those within the overlap window); a
 * busier window needs a full listing, so cursors stay small.
 */
export const MAX_SEEN = 1000;

/**
 * Whether `value` looks like a Unix time in whole seconds (between 2001 and
 * 5138), so milliseconds or strings are rejected.
 */
export function isSeconds(value: unknown): value is number {
	return (
		Number.isInteger(value) && Number(value) >= 1e9 && Number(value) < 1e11
	);
}

/** Position in the activity log, encoded in the cursor string. */
export interface ActivityCursor {
	/** kDrive id of the remote folder, to detect a replaced folder. */
	rootId: number;
	/** Server time (seconds) from which the log is read next time. */
	since: number;
	/** Ids of activities at or after `since` that were already handled. */
	seen: number[];
}

const CURSOR_PREFIX = "kdrive-activities.v1";
const CURSOR_PATTERN =
	/^kdrive-activities\.v1:(\d+):(\d+):((?:\d+(?:,\d+)*)?)$/;

export function encodeCursor(cursor: ActivityCursor): string {
	return `${CURSOR_PREFIX}:${cursor.rootId}:${cursor.since}:${cursor.seen.join(",")}`;
}

/** Parses a cursor from {@link encodeCursor}; `null` if it is not one. */
export function parseCursor(value: string): ActivityCursor | null {
	const m = CURSOR_PATTERN.exec(value);
	if (!m) {
		return null;
	}
	return {
		rootId: Number(m[1]),
		since: Number(m[2]),
		seen: m[3] ? m[3].split(",").map(Number) : [],
	};
}

/** Activities that change where an item is or what it contains. */
const CONTENT_ACTIONS = new Set([
	"file_create",
	"file_update",
	"file_trash",
	"file_restore",
	"file_delete",
]);
const MOVE_ACTIONS = new Set(["file_rename", "file_move", "file_move_out"]);
/** Activities that do not change names, locations or content. */
const IGNORED_ACTIONS = new Set([
	"file_access",
	"file_categorize",
	"file_uncategorize",
	"file_ia_categorize",
	"file_color_update",
	"file_color_delete",
	"file_favorite_create",
	"file_favorite_remove",
	"file_share_create",
	"file_share_update",
	"file_share_delete",
	"share_link_create",
	"share_link_update",
	"share_link_delete",
	"share_link_show",
	"comment_create",
	"comment_update",
	"comment_delete",
	"comment_like",
	"comment_unlike",
	"comment_resolve",
	"collaborative_folder_access",
	"collaborative_folder_create",
	"collaborative_folder_update",
	"collaborative_folder_delete",
	"collaborative_user_create",
]);
// Everything else, including `file_rename_alias` (paths as seen by an
// external user) and dropbox uploads (`collaborative_user_access`), is
// treated as ambiguous.

/** A rename or move that can be reported as a single `moved` change. */
export interface MoveCandidate {
	fileId: number;
	from: string;
	to: string;
}

/** Vault paths touched by a set of activities. */
export interface TouchedPaths {
	/** Each touched vault path with the item kind, if known. */
	paths: Map<string, EntryKind | undefined>;
	/** Moves whose paths no other activity touches. */
	moves: MoveCandidate[];
	/**
	 * Paths where, according to the log, a live item with this id is now.
	 * If the lookup finds something else, the log's paths cannot be trusted.
	 */
	expected: Map<string, number>;
}

/**
 * Converts an activity's drive path to a vault path: `null` if it is
 * outside the remote folder, `undefined` if it is missing or invalid.
 */
function toVaultPath(
	drivePath: string | null | undefined,
	remoteFolder: string,
): string | null | undefined {
	if (typeof drivePath !== "string" || drivePath.trim() === "") {
		return undefined;
	}
	let path: string;
	try {
		path = normalisePath(drivePath);
	} catch {
		return undefined;
	}
	if (remoteFolder === "") {
		return path;
	}
	if (path === remoteFolder) {
		return "";
	}
	return path.startsWith(`${remoteFolder}/`)
		? path.slice(remoteFolder.length + 1)
		: null;
}

function kindOf(activity: KDriveActivity): EntryKind | undefined {
	const type = activity.file?.type;
	return type === "dir" ? "folder" : type === "file" ? "file" : undefined;
}

/** Whether one path equals the other or contains it. */
function related(a: string, b: string): boolean {
	return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Collects the vault paths touched by activities of the remote folder
 * subtree. Returns `null` when the activities cannot be interpreted safely
 * (unknown action, missing or unexpected paths, the remote folder itself
 * changed), so the caller must fall back to a full listing.
 */
export function touchedPaths(
	activities: KDriveActivity[],
	rootId: number,
	remoteFolder: string,
): TouchedPaths | null {
	const sorted = [...activities].sort(
		(a, b) => a.created_at - b.created_at || a.id - b.id,
	);
	const paths = new Map<string, EntryKind | undefined>();
	const touchedBy = new Map<string, Set<number>>();
	const byFile = new Map<
		number,
		{
			onlyMoves: boolean;
			from?: string | null;
			to?: string | null;
			/** Path after the last activity, if the item is live now. */
			live?: string | null;
		}
	>();
	for (const activity of sorted) {
		const { action } = activity;
		if (IGNORED_ACTIONS.has(action)) {
			continue;
		}
		const isMove = MOVE_ACTIONS.has(action);
		if (
			(!isMove && !CONTENT_ACTIONS.has(action)) ||
			activity.file_id === rootId ||
			!Number.isInteger(activity.id) ||
			!Number.isInteger(activity.file_id) ||
			// Without `with=file`, paths could not be checked against ids.
			activity.file === undefined
		) {
			return null;
		}
		const oldPath = toVaultPath(activity.old_path, remoteFolder);
		const newPath = toVaultPath(activity.new_path, remoteFolder);
		const inside = [oldPath, newPath].filter(
			(p): p is string => typeof p === "string",
		);
		// Every activity of the subtree must name a path inside it, and only
		// the remote folder's own activities may name the folder itself.
		if (inside.length === 0 || inside.includes("")) {
			return null;
		}
		const kind = kindOf(activity);
		for (const path of inside) {
			paths.set(path, paths.get(path) ?? kind);
			const ids = touchedBy.get(path) ?? new Set<number>();
			ids.add(activity.file_id);
			touchedBy.set(path, ids);
		}
		const track = byFile.get(activity.file_id) ?? { onlyMoves: true };
		if (isMove) {
			if (oldPath === undefined || newPath === undefined) {
				return null;
			}
			if (!("from" in track)) {
				track.from = oldPath;
			}
			track.to = newPath;
		} else {
			track.onlyMoves = false;
		}
		const file = activity.file;
		track.live =
			file && file.status !== "trashed" && file.status !== "trash_inherited"
				? newPath
				: null;
		byFile.set(activity.file_id, track);
	}
	const expected = new Map<string, number>();
	for (const [fileId, track] of byFile) {
		if (track.live === undefined || track.live === null) {
			continue;
		}
		if (expected.has(track.live)) {
			return null;
		}
		expected.set(track.live, fileId);
	}
	const moves: MoveCandidate[] = [];
	for (const [fileId, track] of byFile) {
		const { from, to } = track;
		if (!track.onlyMoves || !from || !to || from === to) {
			continue;
		}
		const isolated = [...touchedBy].every(([path, ids]) =>
			path === from || path === to
				? ids.size === 1
				: !related(path, from) && !related(path, to),
		);
		if (isolated) {
			moves.push({ fileId, from, to });
		}
	}
	return { paths, moves, expected };
}
