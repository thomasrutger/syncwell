/**
 * Safety brake: stop and ask before a sync deletes or overwrites an unusual
 * number of files.
 *
 * {@link checkSafety} inspects a plan from {@link planSync} before it runs.
 * It is a pure function. It trips when:
 *
 * - the plan deletes (to the trash, on either side) or overwrites existing
 *   files more than {@link SafetySettings.maxFiles} times, or for more than
 *   {@link SafetySettings.maxPercent} percent of the synced files (once at
 *   least {@link SafetySettings.minFilesForPercent} files are affected); or
 * - one side appears empty (or nearly) while the other side and the state
 *   are not, which usually means a wrong folder, an unmounted drive or a
 *   wiped vault rather than an intended mass deletion.
 *
 * Keep-both conflicts never overwrite anything and do not count; nor do
 * folder deletions, which only remove empty folders.
 */

import type { Entry } from "../backends/backend";
import type { PlanAction, Side } from "./plan";
import type { SyncedFile } from "./state";

/** User settings of the safety brake. */
export interface SafetySettings {
	/** Whether the brake is on at all. */
	enabled: boolean;
	/**
	 * Trip when more files than this would be deleted or overwritten;
	 * `0` disables this limit.
	 */
	maxFiles: number;
	/**
	 * Trip when more than this percentage of the synced files would be
	 * deleted or overwritten; `0` disables this limit.
	 */
	maxPercent: number;
	/**
	 * Apply {@link maxPercent} only when at least this many files would be
	 * deleted or overwritten, so a few changes in a small vault don't trip.
	 */
	minFilesForPercent: number;
	/** Trip when one side appears empty while the other and the state are not. */
	checkEmptySide: boolean;
}

/** Defaults: on, 10 files or 10% (of at least 5 files), empty-side check on. */
export const DEFAULT_SAFETY_SETTINGS: Readonly<SafetySettings> = Object.freeze({
	enabled: true,
	maxFiles: 10,
	maxPercent: 10,
	minFilesForPercent: 5,
	checkEmptySide: true,
});

/**
 * A side counts as nearly empty when it holds at most this fraction of the
 * files recorded in the state (so only a truly empty side for small vaults).
 */
export const NEARLY_EMPTY_FRACTION = 0.1;

/** What {@link checkSafety} looks at besides the plan. */
export interface SafetyContext {
	/** The local listing the plan was made from. */
	local: readonly Entry[];
	/** The remote listing the plan was made from. */
	remote: readonly Entry[];
	/** The last synced state the plan was made from. */
	state: Iterable<readonly [string, SyncedFile]>;
}

/** One destructive change in a plan. */
export interface AffectedChange {
	/** The path on `side` as it is when the action runs. */
	path: string;
	/** The side where the file is deleted or overwritten. */
	side: Side;
	change: "delete" | "overwrite";
}

/** Why the brake tripped. */
export type SafetyReason =
	| {
			type: "too-many-changes";
			/** Files deleted or overwritten (`deletions + overwrites`). */
			count: number;
			deletions: number;
			overwrites: number;
			/** Synced files the percentage is based on. */
			total: number;
			/** The limits that were exceeded (`0` = not exceeded). */
			maxFiles: number;
			maxPercent: number;
	  }
	| {
			type: "empty-side";
			/** The side that appears empty. */
			side: Side;
			/** Files on the empty side, on the other side and in the state. */
			sideFiles: number;
			otherFiles: number;
			stateFiles: number;
	  };

/** A tripped brake: why, and what the plan would affect. */
export interface SafetyTrip {
	ok: false;
	reasons: SafetyReason[];
	/** Every file the plan deletes or overwrites, sorted by path. */
	affected: AffectedChange[];
}

/** Result of {@link checkSafety}. */
export type SafetyResult = { ok: true } | SafetyTrip;

/** Checks whether `plan` may run without asking the user. */
export function checkSafety(
	plan: readonly PlanAction[],
	context: SafetyContext,
	settings: SafetySettings = DEFAULT_SAFETY_SETTINGS,
): SafetyResult {
	if (!settings.enabled) return { ok: true };

	const affected = destructiveChanges(plan);
	const reasons: SafetyReason[] = [];

	const stateFiles = countIterable(context.state);
	const count = affected.length;
	const total = stateFiles;
	const overFiles = settings.maxFiles > 0 && count > settings.maxFiles;
	const overPercent =
		settings.maxPercent > 0 &&
		count > 0 &&
		count >= settings.minFilesForPercent &&
		count * 100 > settings.maxPercent * total;
	if (overFiles || overPercent) {
		const deletions = affected.filter((a) => a.change === "delete").length;
		reasons.push({
			type: "too-many-changes",
			count,
			deletions,
			overwrites: count - deletions,
			total,
			maxFiles: overFiles ? settings.maxFiles : 0,
			maxPercent: overPercent ? settings.maxPercent : 0,
		});
	}

	if (settings.checkEmptySide) {
		const files = {
			local: countFiles(context.local),
			remote: countFiles(context.remote),
		};
		for (const side of ["local", "remote"] as const) {
			const other = side === "local" ? "remote" : "local";
			if (
				stateFiles > 0 &&
				files[other] > 0 &&
				files[side] <= stateFiles * NEARLY_EMPTY_FRACTION
			) {
				reasons.push({
					type: "empty-side",
					side,
					sideFiles: files[side],
					otherFiles: files[other],
					stateFiles,
				});
			}
		}
	}

	return reasons.length === 0 ? { ok: true } : { ok: false, reasons, affected };
}

/** Every file deletion and every overwrite of an existing file in `plan`. */
export function destructiveChanges(
	plan: readonly PlanAction[],
): AffectedChange[] {
	const changes: AffectedChange[] = [];
	for (const action of plan) {
		switch (action.type) {
			case "delete":
				if (action.kind === "file") {
					changes.push({
						path: action.path,
						side: action.side,
						change: "delete",
					});
				}
				break;
			case "upload":
				if (action.remote !== null) {
					changes.push({
						path: action.path,
						side: "remote",
						change: "overwrite",
					});
				}
				break;
			case "download":
				if (action.local !== null) {
					changes.push({
						path: action.path,
						side: "local",
						change: "overwrite",
					});
				}
				break;
		}
	}
	return changes.sort(
		(a, b) =>
			compare(a.path, b.path) ||
			compare(a.side, b.side) ||
			compare(a.change, b.change),
	);
}

function countFiles(entries: readonly Entry[]): number {
	let n = 0;
	for (const entry of entries) if (entry.kind === "file") n++;
	return n;
}

function countIterable(items: Iterable<unknown>): number {
	let n = 0;
	for (const _ of items) n++;
	return n;
}

function compare(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}
