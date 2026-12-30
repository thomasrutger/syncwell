import { describe, expect, it } from "vitest";
import type { Entry } from "../backends/backend";
import { type PlanAction, planSync } from "./plan";
import {
	checkSafety,
	DEFAULT_SAFETY_SETTINGS,
	destructiveChanges,
	type SafetyContext,
	type SafetySettings,
} from "./safety";
import { type SyncedFile, snapshotOf } from "./state";

const file = (path: string, extra: Partial<Entry> = {}): Entry => ({
	path,
	kind: "file",
	size: 10,
	mtime: 5000,
	...extra,
});
const folder = (path: string): Entry => ({
	path,
	kind: "folder",
	size: 0,
	mtime: 0,
});

const names = (n: number, prefix = "f"): string[] =>
	Array.from(
		{ length: n },
		(_, i) => `${prefix}${String(i).padStart(4, "0")}.md`,
	);

/** A vault of `n` files synced before and unchanged on both sides. */
function vault(n: number) {
	const local = names(n).map((p) => file(p));
	const remote = names(n).map((p) => file(p));
	const state = new Map<string, SyncedFile>(
		local.map((e) => [e.path, { local: snapshotOf(e), remote: snapshotOf(e) }]),
	);
	return { local, remote, state };
}

/** Plans `local`/`remote` against `state` and checks the result. */
function check(
	local: Entry[],
	remote: Entry[],
	state: Map<string, SyncedFile>,
	settings: Partial<SafetySettings> = {},
) {
	const plan = planSync({
		local,
		remote,
		state: state.entries(),
		localMtimePrecisionMs: 1,
		remoteMtimePrecisionMs: 1,
	});
	const context: SafetyContext = { local, remote, stateFiles: state.size };
	return {
		plan,
		result: checkSafety(plan, context, {
			...DEFAULT_SAFETY_SETTINGS,
			...settings,
		}),
	};
}

const changed = (e: Entry): Entry => ({ ...e, size: e.size + 1 });

describe("checkSafety", () => {
	it("passes a plan without destructive changes", () => {
		const v = vault(50);
		const { plan, result } = check(
			[...v.local, ...names(30, "new").map((p) => file(p))],
			v.remote,
			v.state,
		);
		expect(plan.filter((a) => a.type === "upload")).toHaveLength(30);
		expect(result).toEqual({ ok: true });
	});

	it("passes up to maxFiles deletions and trips above", () => {
		const v = vault(1000);
		expect(check(v.local.slice(10), v.remote, v.state).result.ok).toBe(true);

		const { result } = check(v.local.slice(11), v.remote, v.state);
		expect(result).toEqual({
			ok: false,
			reasons: [
				{
					type: "too-many-changes",
					count: 11,
					deletions: 11,
					overwrites: 0,
					total: 1000,
					maxFiles: 10,
					maxPercent: 0,
				},
			],
			affected: names(11).map((path) => ({
				path,
				side: "remote",
				change: "delete",
			})),
		});
	});

	it("trips on the percentage of synced files", () => {
		const v = vault(50);
		const settings = { maxFiles: 0 };
		// 5 of 50 = 10%: not more than the limit.
		expect(check(v.local.slice(5), v.remote, v.state, settings).result.ok).toBe(
			true,
		);
		const { result } = check(v.local.slice(6), v.remote, v.state, settings);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.reasons).toEqual([
			expect.objectContaining({
				type: "too-many-changes",
				count: 6,
				total: 50,
				maxFiles: 0,
				maxPercent: 10,
			}),
		]);
	});

	it("applies the percentage only from minFilesForPercent affected files", () => {
		const v = vault(20);
		// 4 of 20 = 20%, but fewer than the default minimum of 5 files.
		expect(check(v.local.slice(4), v.remote, v.state).result.ok).toBe(true);
		const five = check(v.local.slice(5), v.remote, v.state).result;
		expect(!five.ok && five.reasons[0]).toMatchObject({
			count: 5,
			maxFiles: 0,
			maxPercent: 10,
		});
		const strict = { minFilesForPercent: 0 };
		expect(check(v.local.slice(3), v.remote, v.state, strict).result.ok).toBe(
			false,
		);
	});

	it("reports both limits when both are exceeded", () => {
		const v = vault(100);
		const { result } = check(v.local.slice(20), v.remote, v.state);
		expect(!result.ok && result.reasons[0]).toMatchObject({
			maxFiles: 10,
			maxPercent: 10,
		});
	});

	it("counts deletions on both sides together with overwrites", () => {
		const v = vault(1000);
		// 4 deleted locally (-> delete remote), 4 deleted remotely
		// (-> delete local), 2 changed remotely (-> overwrite local),
		// 2 changed locally (-> overwrite remote).
		const local = v.local.map((e, i) => (i >= 10 && i < 12 ? changed(e) : e));
		const remote = v.remote.map((e, i) => (i >= 8 && i < 10 ? changed(e) : e));
		const { result } = check(
			local.filter((_, i) => i >= 4),
			remote.filter((_, i) => i < 4 || i >= 8),
			v.state,
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.reasons[0]).toMatchObject({
			count: 12,
			deletions: 8,
			overwrites: 4,
		});
		expect(
			result.affected.map((a) => `${a.change} ${a.side} ${a.path}`),
		).toEqual([
			"delete remote f0000.md",
			"delete remote f0001.md",
			"delete remote f0002.md",
			"delete remote f0003.md",
			"delete local f0004.md",
			"delete local f0005.md",
			"delete local f0006.md",
			"delete local f0007.md",
			"overwrite local f0008.md",
			"overwrite local f0009.md",
			"overwrite remote f0010.md",
			"overwrite remote f0011.md",
		]);
	});

	it("does not count keep-both conflicts as overwrites", () => {
		const v = vault(100);
		const local = v.local.map((e, i) => (i < 50 ? changed(e) : e));
		const remote = v.remote.map((e, i) =>
			i < 50 ? { ...e, size: e.size + 2 } : e,
		);
		const { plan, result } = check(local, remote, v.state);
		expect(plan.filter((a) => a.type === "conflict")).toHaveLength(50);
		expect(result).toEqual({ ok: true });
	});

	it("does not count restores of deleted files or new files", () => {
		const v = vault(100);
		// Deleted locally but changed remotely: restored by download.
		const local = v.local.slice(50);
		const remote = v.remote.map((e, i) => (i < 50 ? changed(e) : e));
		const { plan, result } = check(local, remote, v.state);
		expect(plan.filter((a) => a.type === "download")).toHaveLength(50);
		expect(result).toEqual({ ok: true });
	});

	it("does not count folder deletions", () => {
		const plan: PlanAction[] = names(20, "dir").map((path) => ({
			type: "delete",
			side: "local",
			kind: "folder",
			path,
			entry: folder(path),
			trash: true,
			onlyIfEmpty: true,
		}));
		expect(destructiveChanges(plan)).toEqual([]);
	});

	it("can disable either limit or the whole brake", () => {
		const v = vault(100);
		const local = v.local.slice(50);
		expect(
			check(local, v.remote, v.state, { maxFiles: 0, maxPercent: 0 }).result,
		).toEqual({ ok: true });
		expect(check(local, v.remote, v.state, { maxPercent: 0 }).result.ok).toBe(
			false,
		);
		expect(check(local, v.remote, v.state, { enabled: false }).result).toEqual({
			ok: true,
		});
	});

	it("trips when the remote appears empty", () => {
		const v = vault(30);
		const { result } = check(v.local, [], v.state);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.reasons).toContainEqual({
			type: "empty-side",
			side: "remote",
			sideFiles: 0,
			otherFiles: 30,
			stateFiles: 30,
		});
		expect(result.affected).toHaveLength(30);
		expect(result.affected.every((a) => a.side === "local")).toBe(true);
	});

	it("trips when the local vault appears empty, even with high limits", () => {
		const v = vault(5);
		const { result } = check([], v.remote, v.state, {
			maxFiles: 0,
			maxPercent: 0,
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.reasons).toEqual([
			{
				type: "empty-side",
				side: "local",
				sideFiles: 0,
				otherFiles: 5,
				stateFiles: 5,
			},
		]);
	});

	it("treats a side holding at most 10% of the synced files as nearly empty", () => {
		const v = vault(100);
		const limits = { maxFiles: 0, maxPercent: 0 };
		const nearly = check(v.local, v.remote.slice(0, 10), v.state, limits);
		expect(!nearly.result.ok && nearly.result.reasons).toEqual([
			expect.objectContaining({ type: "empty-side", sideFiles: 10 }),
		]);
		expect(
			check(v.local, v.remote.slice(0, 11), v.state, limits).result,
		).toEqual({ ok: true });
	});

	it("ignores folders when counting files on a side", () => {
		const v = vault(20);
		const { result } = check(v.local, [folder("a"), folder("b")], v.state, {
			maxFiles: 0,
			maxPercent: 0,
		});
		expect(!result.ok && result.reasons[0]).toMatchObject({
			type: "empty-side",
			side: "remote",
			sideFiles: 0,
		});
	});

	it("does not trip on a first sync into an empty side", () => {
		const local = names(500).map((p) => file(p));
		expect(check(local, [], new Map()).result).toEqual({ ok: true });
		expect(check([], local, new Map()).result).toEqual({ ok: true });
	});

	it("does not trip the empty-side check when both sides are empty", () => {
		const v = vault(30);
		const { plan, result } = check([], [], v.state);
		expect(plan.every((a) => a.type === "forget")).toBe(true);
		expect(result).toEqual({ ok: true });
	});

	it("can disable the empty-side check", () => {
		const v = vault(30);
		const { result } = check(v.local, [], v.state, {
			checkEmptySide: false,
			maxFiles: 0,
			maxPercent: 0,
		});
		expect(result).toEqual({ ok: true });
	});

	it("uses the defaults when no settings are given", () => {
		const v = vault(100);
		const local = v.local.slice(11);
		const plan = planSync({
			local,
			remote: v.remote,
			state: v.state.entries(),
			localMtimePrecisionMs: 1,
			remoteMtimePrecisionMs: 1,
		});
		const result = checkSafety(plan, {
			local,
			remote: v.remote,
			stateFiles: v.state.size,
		});
		expect(result.ok).toBe(false);
	});
});
