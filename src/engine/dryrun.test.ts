import { describe, expect, it } from "vitest";
import type { Entry } from "../backends/backend";
import { dryRunHeadline, formatDryRunSummary, summarisePlan } from "./dryrun";
import { type PlanAction, planSync } from "./plan";
import { snapshotOf } from "./state";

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

describe("summarisePlan", () => {
	it("reports nothing to sync for an empty plan", () => {
		const summary = summarisePlan([]);
		expect(summary.totalChanges).toBe(0);
		expect(summary.sections.every((s) => s.items.length === 0)).toBe(true);
		expect(dryRunHeadline(summary)).toBe(
			"Nothing to sync: no files would change.",
		);
	});

	it("groups every action kind, sorts by path and counts", () => {
		const plan: PlanAction[] = [
			{
				type: "rename",
				side: "remote",
				kind: "file",
				from: "A.md",
				to: "a.md",
				entry: file("A.md"),
			},
			{ type: "mkdir", side: "local", path: "new" },
			{ type: "mkdir", side: "remote", path: "up" },
			{
				type: "upload",
				path: "z.md",
				reason: "new",
				local: file("z.md"),
				remote: null,
			},
			{
				type: "upload",
				path: "b.md",
				reason: "changed",
				local: file("b.md"),
				remote: file("b.md"),
			},
			{
				type: "download",
				path: "d.md",
				reason: "restore",
				remote: file("d.md"),
				local: null,
			},
			{
				type: "link",
				path: "same.md",
				local: file("same.md"),
				remote: file("same.md"),
			},
			{
				type: "conflict",
				path: "c.md",
				reason: "both-changed",
				copySide: "remote",
				local: file("c.md"),
				remote: file("c.md"),
				mayBeIdentical: true,
			},
			{
				type: "delete",
				side: "local",
				kind: "file",
				path: "old/x.md",
				entry: file("old/x.md"),
				trash: true,
				onlyIfEmpty: false,
			},
			{
				type: "delete",
				side: "local",
				kind: "folder",
				path: "old",
				entry: folder("old"),
				trash: true,
				onlyIfEmpty: true,
			},
			{
				type: "delete",
				side: "remote",
				kind: "file",
				path: "gone.md",
				entry: file("gone.md"),
				trash: true,
				onlyIfEmpty: false,
			},
			{ type: "forget", path: "lost.md" },
		];
		const summary = summarisePlan(plan);

		const byId = Object.fromEntries(
			summary.sections.map((s) => [s.id, s.items]),
		);
		expect(byId.upload).toEqual([
			{ path: "b.md", detail: "changed" },
			{ path: "z.md", detail: "new file" },
		]);
		expect(byId.download).toEqual([
			{ path: "d.md", detail: "restore (deleted on the other side)" },
		]);
		expect(byId["mkdir-local"]).toEqual([{ path: "new" }]);
		expect(byId["mkdir-remote"]).toEqual([{ path: "up" }]);
		expect(byId["rename-remote"]).toEqual([
			{ path: "a.md", detail: "from A.md" },
		]);
		expect(byId["delete-local"]).toEqual([
			{ path: "old", detail: "folder, only if empty" },
			{ path: "old/x.md", detail: undefined },
		]);
		expect(byId["delete-remote"]).toEqual([
			{ path: "gone.md", detail: undefined },
		]);
		expect(byId.conflict).toEqual([
			{
				path: "c.md",
				detail:
					"changed on both sides; remote version saved as conflict copy; may be identical, will be compared",
			},
		]);
		expect(summary.counts).toMatchObject({
			upload: 2,
			"delete-local": 2,
			conflict: 1,
			"rename-local": 0,
		});
		expect(summary.totalChanges).toBe(10);
		expect(summary.linked).toBe(1);
		expect(summary.forgotten).toBe(1);
		expect(dryRunHeadline(summary)).toBe(
			"2 uploads, 1 download, 2 folders to create, 1 rename, 3 deletions to trash, 1 conflict.",
		);
	});

	it("summarises a real plan and renders it as text", () => {
		const kept = file("kept.md");
		const plan = planSync({
			local: [file("notes/new.md"), folder("notes")],
			remote: [file("remote.md")],
			state: [
				["kept.md", { local: snapshotOf(kept), remote: snapshotOf(kept) }],
			],
			localMtimePrecisionMs: 1,
			remoteMtimePrecisionMs: 1000,
		});
		const text = formatDryRunSummary(summarisePlan(plan));
		expect(text).toBe(
			[
				"Dry run: 1 upload, 1 download, 1 folder to create.",
				"",
				"Upload to remote (1):",
				"  notes/new.md (new file)",
				"",
				"Download to vault (1):",
				"  remote.md (new file)",
				"",
				"Create folders on remote (1):",
				"  notes",
			].join("\n"),
		);
	});

	it.each([
		[
			"first-sync",
			"local",
			"on both sides, not synced before; vault version saved as conflict copy",
		],
		[
			"kind-mismatch",
			"remote",
			"file on one side, folder on the other; remote version saved as conflict copy",
		],
		[
			"name-collision",
			"remote",
			"name differs only in case or accents from another; remote version saved as conflict copy",
		],
	] as const)(
		"describes %s conflicts (copy on %s)",
		(reason, copySide, detail) => {
			const summary = summarisePlan([
				{
					type: "conflict",
					path: "n.md",
					reason,
					copySide,
					local: copySide === "local" ? file("n.md") : null,
					remote: copySide === "remote" ? file("n.md") : null,
					mayBeIdentical: false,
				},
			]);
			expect(summary.sections.find((s) => s.id === "conflict")?.items).toEqual([
				{ path: "n.md", detail },
			]);
		},
	);

	it("labels deletes from onlyIfEmpty", () => {
		const summary = summarisePlan([
			{
				type: "delete",
				side: "remote",
				kind: "folder",
				path: "f",
				entry: folder("f"),
				trash: true,
				onlyIfEmpty: false,
			},
		]);
		expect(
			summary.sections.find((s) => s.id === "delete-remote")?.items,
		).toEqual([{ path: "f", detail: "folder" }]);
	});

	it("rejects unknown plan actions", () => {
		const bogus = { type: "explode", path: "x" } as unknown as PlanAction;
		expect(() => summarisePlan([bogus])).toThrow(/unknown plan action/);
	});

	it("does not mutate the plan", () => {
		const plan: PlanAction[] = [
			{
				type: "upload",
				path: "b",
				reason: "new",
				local: file("b"),
				remote: null,
			},
			{
				type: "upload",
				path: "a",
				reason: "new",
				local: file("a"),
				remote: null,
			},
		];
		const copy = structuredClone(plan);
		summarisePlan(plan);
		expect(plan).toEqual(copy);
	});
});
