import { describe, expect, it } from "vitest";
import type { ExecuteResult } from "../engine/execute";
import type { ConflictAction, PlanAction } from "../engine/plan";
import type { SyncResult } from "../engine/sync";
import { SyncLog } from "../sync-log";
import {
	shouldNotify,
	statusBarText,
	statusBarTooltip,
	summariseResult,
} from "./status-text";

function result(overrides: Partial<ExecuteResult> = {}): SyncResult {
	return {
		plan: [],
		execution: {
			total: 0,
			completed: {
				rename: 0,
				mkdir: 0,
				upload: 0,
				download: 0,
				link: 0,
				conflict: 0,
				delete: 0,
				forget: 0,
			},
			failed: [],
			skipped: [],
			pendingConflicts: [],
			aborted: null,
			...overrides,
		},
	};
}

const completed = (counts: Partial<ExecuteResult["completed"]>) =>
	({
		...result().execution?.completed,
		...counts,
	}) as ExecuteResult["completed"];

describe("summariseResult", () => {
	it("says up to date when nothing changed", () => {
		expect(summariseResult(result())).toEqual({
			level: "info",
			message: "Up to date.",
			changed: false,
		});
	});

	it("counts changes and problems", () => {
		const summary = summariseResult(
			result({
				completed: completed({ upload: 2, download: 1, delete: 1 }),
				failed: [{ action: {} as PlanAction, reason: "error" }],
				pendingConflicts: [{} as ConflictAction, {} as ConflictAction],
			}),
		);
		expect(summary).toEqual({
			level: "warn",
			message:
				"Synced: 2 uploaded, 1 downloaded, 1 moved to trash. 1 failed (retried next sync), 2 conflicts pending.",
			changed: true,
		});
	});

	it("reports an aborted run as an error", () => {
		const summary = summariseResult(
			result({ aborted: { error: new Error("You are offline.") } }),
		);
		expect(summary.level).toBe("error");
		expect(summary.message).toBe("Sync stopped: You are offline. Up to date.");
	});

	it("reports a run stopped before executing as cancelled", () => {
		expect(summariseResult({ plan: [], execution: null }).message).toBe(
			"Sync cancelled; nothing was changed.",
		);
	});
});

describe("status bar", () => {
	it("shows the state and the last sync time", () => {
		const time = new Date(2026, 11, 30, 9, 5).getTime();
		expect(statusBarText({ state: "idle", lastSync: null })).toBe(
			"Syncwell: not synced yet",
		);
		expect(statusBarText({ state: "idle", lastSync: time })).toBe(
			"Syncwell: synced 09:05",
		);
		expect(statusBarText({ state: "syncing", done: 0, total: null })).toBe(
			"Syncwell: checking…",
		);
		expect(statusBarText({ state: "syncing", done: 3, total: 7 })).toBe(
			"Syncwell: syncing 3/7",
		);
		const error = {
			state: "error",
			message: "Bad token.",
			lastSync: time,
		} as const;
		expect(statusBarText(error)).toBe("Syncwell: sync failed");
		expect(statusBarTooltip(error)).toContain("Bad token.");
		expect(statusBarTooltip(error)).toContain("2026-12-30 09:05");
	});
});

describe("shouldNotify", () => {
	const quiet = { level: "info", changed: false } as const;
	it("always notifies manual runs", () => {
		expect(shouldNotify("manual", quiet, false)).toBe(true);
	});

	it("notifies automatic runs only on mobile, for changes or problems", () => {
		expect(shouldNotify("interval", quiet, true)).toBe(false);
		expect(shouldNotify("interval", { ...quiet, changed: true }, true)).toBe(
			true,
		);
		expect(shouldNotify("startup", { ...quiet, level: "error" }, true)).toBe(
			true,
		);
		expect(shouldNotify("startup", { ...quiet, level: "error" }, false)).toBe(
			false,
		);
	});
});

describe("SyncLog", () => {
	it("keeps the newest entries and formats them as text", () => {
		let now = new Date(2026, 0, 2, 3, 4, 5).getTime();
		const log = new SyncLog(2, () => now++);
		let changes = 0;
		log.onChange(() => changes++);
		log.info("one");
		log.warn("two");
		log.error("three");
		expect(log.entries.map((e) => e.message)).toEqual(["two", "three"]);
		expect(log.format()).toBe(
			"2026-01-02 03:04:05 WARN  two\n2026-01-02 03:04:05 ERROR three",
		);
		log.clear();
		expect(log.entries).toEqual([]);
		expect(changes).toBe(4);
	});
});
