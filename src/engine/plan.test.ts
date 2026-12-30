import { describe, expect, it } from "vitest";
import type { Entry } from "../backends/backend";
import { fileChanged, type PlanAction, type PlanInput, planSync } from "./plan";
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
const synced = (local: Entry, remote: Entry): SyncedFile => ({
	local: snapshotOf(local),
	remote: snapshotOf(remote),
});

/** Local backend reports ms, remote reports seconds. */
const plan = (
	local: Entry[],
	remote: Entry[],
	state: Record<string, SyncedFile> = {},
	options: Partial<PlanInput> = {},
): PlanAction[] =>
	planSync({
		local,
		remote,
		state: Object.entries(state),
		localMtimePrecisionMs: 1,
		remoteMtimePrecisionMs: 1000,
		...options,
	});

/** Compact `type side path` summary of a plan. */
const summary = (actions: PlanAction[]): string[] =>
	actions.map((a) => {
		switch (a.type) {
			case "rename":
				return `rename ${a.side} ${a.from} -> ${a.to}`;
			case "mkdir":
				return `mkdir ${a.side} ${a.path}`;
			case "delete":
				return `delete ${a.side} ${a.path}`;
			case "upload":
			case "download":
				return `${a.type} ${a.path} (${a.reason})`;
			case "conflict":
				return `conflict ${a.path} (${a.reason}, copy ${a.copySide}${a.mayBeIdentical ? ", maybe identical" : ""})`;
			default:
				return `${a.type} ${a.path}`;
		}
	});

// Synced baseline: local in ms, remote rounded to seconds, with revision.
const L0 = file("note.md", { mtime: 5123 });
const R0 = file("note.md", { mtime: 5000, revision: "r1" });
const L1 = file("note.md", { mtime: 9000, size: 11 });
const R1 = file("note.md", { mtime: 9000, revision: "r2", size: 12 });
const STATE = { "note.md": synced(L0, R0) };

describe("planSync: README table", () => {
	const rows: [string, Entry[], Entry[], string[]][] = [
		["unchanged / unchanged", [L0], [R0], []],
		["changed / unchanged", [L1], [R0], ["upload note.md (changed)"]],
		["unchanged / changed", [L0], [R1], ["download note.md (changed)"]],
		[
			"changed / changed",
			[L1],
			[R1],
			["conflict note.md (both-changed, copy local)"],
		],
		["deleted / unchanged", [], [R0], ["delete remote note.md"]],
		["unchanged / deleted", [L0], [], ["delete local note.md"]],
		["deleted / changed", [], [R1], ["download note.md (restore)"]],
		["changed / deleted", [L1], [], ["upload note.md (restore)"]],
		["deleted / deleted", [], [], ["forget note.md"]],
	];
	it.each(rows)("%s", (_name, local, remote, expected) => {
		expect(summary(plan(local, remote, STATE))).toEqual(expected);
	});

	it("passes current entries as preconditions", () => {
		expect(plan([L1], [R0], STATE)).toEqual([
			{
				type: "upload",
				path: "note.md",
				reason: "changed",
				local: L1,
				remote: R0,
			},
		]);
		expect(plan([L0], [R1], STATE)).toEqual([
			{
				type: "download",
				path: "note.md",
				reason: "changed",
				remote: R1,
				local: L0,
			},
		]);
		expect(plan([L1], [], STATE)).toEqual([
			{
				type: "upload",
				path: "note.md",
				reason: "restore",
				local: L1,
				remote: null,
			},
		]);
		expect(plan([L0], [], STATE)).toEqual([
			{
				type: "delete",
				side: "local",
				kind: "file",
				path: "note.md",
				entry: L0,
				trash: true,
				onlyIfEmpty: false,
			},
		]);
	});

	it("links when both sides changed to the same content", () => {
		const local = file("note.md", { size: 20, hash: "sha256:x", mtime: 1 });
		const remote = file("note.md", {
			size: 20,
			hash: "sha256:x",
			revision: "r9",
		});
		expect(summary(plan([local], [remote], STATE))).toEqual(["link note.md"]);
	});

	it.each([
		["no hashes", {}, {}],
		["one hash", { hash: "sha256:x" }, {}],
		["hashes of different algorithms", { hash: "md5:x" }, { hash: "sha256:x" }],
	])(
		"conflicts when both changed to equal size and mtime with %s",
		(_n, lh, rh) => {
			// A checkbox toggled on two devices within the same remote second.
			const local = file("note.md", { size: 20, mtime: 9400, ...lh });
			const remote = file("note.md", {
				size: 20,
				mtime: 9000,
				revision: "r9",
				...rh,
			});
			expect(plan([local], [remote], STATE)).toEqual([
				{
					type: "conflict",
					path: "note.md",
					reason: "both-changed",
					copySide: "local",
					local,
					remote,
					mayBeIdentical: true,
				},
			]);
		},
	);

	it("does not flag both-changed files of different size as maybe identical", () => {
		expect(plan([L1], [R1], STATE)[0]).toMatchObject({ mayBeIdentical: false });
	});
});

describe("planSync: first sync and new files", () => {
	const rows: [string, Entry, Entry, string][] = [
		[
			"equal hashes",
			file("a.md", { hash: "sha256:1", mtime: 1 }),
			file("a.md", { hash: "sha256:1", mtime: 99_000 }),
			"link a.md",
		],
		[
			"same size, different hashes",
			file("a.md", { hash: "sha256:1" }),
			file("a.md", { hash: "sha256:2" }),
			"conflict a.md (first-sync, copy local)",
		],
		[
			"different size, same mtime",
			file("a.md", { size: 1 }),
			file("a.md", { size: 2 }),
			"conflict a.md (first-sync, copy local)",
		],
		[
			"same size and mtime: only a hint",
			file("a.md", { mtime: 5999 }),
			file("a.md", { mtime: 5000 }),
			"conflict a.md (first-sync, copy local, maybe identical)",
		],
		[
			"same size, other mtime",
			file("a.md", { mtime: 6000 }),
			file("a.md", { mtime: 5000 }),
			"conflict a.md (first-sync, copy local, maybe identical)",
		],
		[
			"hashes of different algorithms",
			file("a.md", { hash: "md5:1" }),
			file("a.md", { hash: "sha256:2" }),
			"conflict a.md (first-sync, copy local, maybe identical)",
		],
		[
			"revisions are not compared across sides",
			file("a.md", { revision: "x", hash: "sha256:1" }),
			file("a.md", { revision: "y", hash: "sha256:1" }),
			"link a.md",
		],
	];
	it.each(rows)("%s", (_name, local, remote, expected) => {
		expect(summary(plan([local], [remote]))).toEqual([expected]);
	});

	it("copies one-sided files and never deletes", () => {
		const actions = plan(
			[file("a.md"), folder("dir"), file("dir/b.md")],
			[file("c.md"), folder("empty")],
		);
		expect(summary(actions)).toEqual([
			"mkdir remote dir",
			"mkdir local empty",
			"upload a.md (new)",
			"download c.md (new)",
			"upload dir/b.md (new)",
		]);
		expect(actions.find((a) => a.type === "upload")).toMatchObject({
			remote: null,
		});
	});
});

describe("planSync: change detection", () => {
	const snap = { size: 10, mtime: 5000, revision: "r1", hash: "sha256:a" };
	const rows: [string, Partial<Entry>, number, boolean][] = [
		[
			"same revision despite other mtime",
			{ revision: "r1", mtime: 8000 },
			1,
			false,
		],
		["other revision with same size and mtime", { revision: "r2" }, 1, true],
		["size differs", { size: 11 }, 1000, true],
		["same hash, touched", { hash: "sha256:a", mtime: 9000 }, 1, false],
		["other hash", { hash: "sha256:b" }, 1, true],
		["mtime within precision", { mtime: 5999 }, 1000, false],
		["mtime at precision", { mtime: 6000 }, 1000, true],
		["mtime differs by 1ms at ms precision", { mtime: 5001 }, 1, true],
		["mtime unchanged", {}, 1, false],
	];
	it.each(rows)("%s", (_name, extra, precision, expected) => {
		const { revision, hash, ...plain } = snap;
		const entry = file("a", extra);
		const snapshot = {
			...plain,
			...(extra.revision ? { revision } : {}),
			...(extra.hash ? { hash } : {}),
		};
		expect(fileChanged(entry, snapshot, precision)).toBe(expected);
	});

	it("tolerates the remote's coarse mtimes without spurious transfers", () => {
		const local = file("n.md", { mtime: 5123 });
		const remote = file("n.md", { mtime: 5000 });
		const state = { "n.md": synced(local, file("n.md", { mtime: 5999 })) };
		expect(plan([local], [remote], state)).toEqual([]);
	});
});

describe("planSync: folders", () => {
	it("deletes a folder deleted remotely only after its children", () => {
		const a = file("dir/sub/a.md");
		const actions = plan([folder("dir"), folder("dir/sub"), a], [], {
			"dir/sub/a.md": synced(a, a),
		});
		expect(summary(actions)).toEqual([
			"delete local dir/sub/a.md",
			"delete local dir/sub",
			"delete local dir",
		]);
		expect(actions.every((x) => x.type === "delete" && x.trash)).toBe(true);
	});

	it("keeps and recreates a deleted folder that still has new content", () => {
		const a = file("dir/a.md");
		expect(
			summary(
				plan([folder("dir"), a, file("dir/new.md")], [], {
					"dir/a.md": synced(a, a),
				}),
			),
		).toEqual([
			"mkdir remote dir",
			"upload dir/new.md (new)",
			"delete local dir/a.md",
		]);
	});

	it("keeps a deleted folder whose file changed (restore)", () => {
		const a = file("dir/a.md");
		expect(
			summary(
				plan([], [folder("dir"), file("dir/a.md", { size: 99 })], {
					"dir/a.md": synced(a, a),
				}),
			),
		).toEqual(["mkdir local dir", "download dir/a.md (restore)"]);
	});

	it("keeps a deleted folder that holds an untracked empty subfolder", () => {
		const a = file("dir/a.md");
		expect(
			summary(
				plan([], [folder("dir"), folder("dir/empty"), a], {
					"dir/a.md": synced(a, a),
				}),
			),
		).toEqual([
			"mkdir local dir",
			"mkdir local dir/empty",
			"delete remote dir/a.md",
		]);
	});

	it("does not delete folders present on both sides", () => {
		const a = file("dir/a.md");
		expect(
			summary(
				plan([folder("dir")], [folder("dir"), a], { "dir/a.md": synced(a, a) }),
			),
		).toEqual(["delete remote dir/a.md"]);
	});

	it("creates nested folders parents first", () => {
		expect(
			summary(plan([], [folder("b/c"), folder("b"), folder("a")])),
		).toEqual(["mkdir local a", "mkdir local b", "mkdir local b/c"]);
	});

	it("treats a file replaced by a folder as a new folder", () => {
		const x = file("x");
		expect(summary(plan([folder("x")], [], { x: synced(x, x) }))).toEqual([
			"mkdir remote x",
			"forget x",
		]);
	});

	it("reports a file/folder clash as a conflict and skips the subtree", () => {
		expect(
			summary(plan([file("x")], [folder("x"), file("x/y.md"), folder("x/z")])),
		).toEqual(["conflict x (kind-mismatch, copy local)"]);
	});
});

describe("planSync: case and Unicode", () => {
	it("follows a local case-only rename", () => {
		const r = file("note.md");
		const actions = plan([file("Note.md")], [r], { "note.md": synced(r, r) });
		expect(summary(actions)).toEqual([
			"rename remote note.md -> Note.md",
			"link Note.md",
			"forget note.md",
		]);
		expect(actions[1]).toMatchObject({ remote: { path: "Note.md" } });
	});

	it("follows a remote case-only rename and a content change", () => {
		const l = file("note.md");
		const actions = plan([l], [file("NOTE.md", { size: 3 })], {
			"note.md": synced(l, l),
		});
		expect(summary(actions)).toEqual([
			"rename local note.md -> NOTE.md",
			"download NOTE.md (changed)",
			"forget note.md",
		]);
	});

	it("keeps the local name when no state says which side renamed", () => {
		const h = { hash: "sha256:1" };
		expect(summary(plan([file("Note.md", h)], [file("note.md", h)]))).toEqual([
			"rename remote note.md -> Note.md",
			"link Note.md",
		]);
		expect(summary(plan([file("Note.md")], [file("note.md")]))).toEqual([
			"rename remote note.md -> Note.md",
			"conflict Note.md (first-sync, copy local, maybe identical)",
		]);
	});

	it("renames a folder once and maps its children", () => {
		const a = file("notes/a.md");
		const actions = plan(
			[folder("Notes"), file("Notes/a.md"), file("Notes/b.md")],
			[folder("notes"), a],
			{ "notes/a.md": synced(a, a) },
		);
		expect(summary(actions)).toEqual([
			"rename remote notes -> Notes",
			"link Notes/a.md",
			"upload Notes/b.md (new)",
			"forget notes/a.md",
		]);
	});

	it("matches NFC and NFD names", () => {
		const nfc = "caf\u00e9.md";
		const nfd = "cafe\u0301.md";
		const l = file(nfd);
		expect(plan([l], [file(nfc)], { [nfd]: synced(l, l) })).toEqual([]);
	});

	it("does not create a second case variant on the other side", () => {
		const a = file("A.md");
		expect(
			summary(plan([a], [a, file("a.md")], { "A.md": synced(a, a) })),
		).toEqual(["conflict a.md (name-collision, copy remote)"]);
	});

	it("does not create a case-variant folder", () => {
		expect(
			summary(plan([folder("A")], [folder("A"), folder("a"), file("a/x.md")])),
		).toEqual(["conflict a (name-collision, copy remote)"]);
	});
});

describe("planSync: guarantees", () => {
	it("orders renames, mkdirs, transfers, deletes, then forgets", () => {
		const gone = file("z/old.md");
		const kept = file("k.md");
		const actions = plan(
			[folder("new"), file("new/a.md"), folder("z"), gone, file("K.md")],
			[kept],
			{
				"z/old.md": synced(gone, gone),
				"k.md": synced(kept, kept),
				"x.md": synced(kept, kept),
			},
		);
		expect(summary(actions)).toEqual([
			"rename remote k.md -> K.md",
			"mkdir remote new",
			"link K.md",
			"upload new/a.md (new)",
			"delete local z/old.md",
			"delete local z",
			"forget k.md",
			"forget x.md",
		]);
	});

	it("is deterministic regardless of input order", () => {
		const a = file("d/a.md");
		const local = [folder("d"), a, file("b.md"), file("C.md"), folder("e")];
		const remote = [file("c.md"), file("f.md"), folder("g"), file("g/h.md")];
		const state = { "d/a.md": synced(a, a), "g/h.md": synced(a, a) };
		const expected = plan(local, remote, state);
		const reversed = planSync({
			local: [...local].reverse(),
			remote: [...remote].reverse(),
			state: Object.entries(state).reverse(),
			localMtimePrecisionMs: 1,
			remoteMtimePrecisionMs: 1000,
		});
		expect(reversed).toEqual(expected);
	});

	it("never deletes without a state record", () => {
		const actions = plan(
			[file("a"), folder("b"), file("b/c")],
			[file("a", { size: 1 }), folder("d"), file("d/e")],
		);
		expect(actions.some((a) => a.type === "delete")).toBe(false);
	});
});

describe("planSync: name collisions on the source side", () => {
	it("copies only one of two new case variants of a file", () => {
		expect(summary(plan([file("Note.md"), file("note.md")], []))).toEqual([
			"upload Note.md (new)",
			"conflict note.md (name-collision, copy local)",
		]);
	});

	it("prefers the variant with a state record", () => {
		const n = file("note.md");
		expect(
			summary(
				plan([], [file("Note.md"), file("note.md", { size: 1 })], {
					"note.md": synced(n, n),
				}),
			),
		).toEqual([
			"conflict Note.md (name-collision, copy remote)",
			"download note.md (restore)",
		]);
	});

	it("creates only one of two new case variants of a folder", () => {
		expect(
			summary(
				plan([folder("A"), file("A/n.md"), folder("a"), file("a/n.md")], []),
			),
		).toEqual([
			"mkdir remote A",
			"upload A/n.md (new)",
			"conflict a (name-collision, copy local)",
		]);
	});
});

describe("planSync: listings", () => {
	it("creates unlisted parent folders of listed entries", () => {
		expect(summary(plan([], [file("a/b/x.md")]))).toEqual([
			"mkdir local a",
			"mkdir local a/b",
			"download a/b/x.md (new)",
		]);
	});

	it("marks folder deletions as only-if-empty", () => {
		const a = file("dir/a.md");
		const actions = plan([folder("dir"), a], [], { "dir/a.md": synced(a, a) });
		expect(
			actions.map((x) => x.type === "delete" && [x.kind, x.onlyIfEmpty]),
		).toEqual([
			["file", false],
			["folder", true],
		]);
	});

	it("plans no deletions, restores or cleanups from an incomplete listing", () => {
		const a = file("dir/a.md");
		const b = file("dir/b.md");
		const c = file("c.md");
		const state = {
			"dir/a.md": synced(a, a),
			"dir/b.md": synced(b, b),
			"dir/gone.md": synced(b, b),
			"c.md": synced(c, c),
		};
		const local = [folder("dir"), a, file("dir/b.md", { size: 1 }), c];
		expect(summary(plan(local, [], state))).toEqual([
			"mkdir remote dir",
			"upload dir/b.md (restore)",
			"delete local dir/a.md",
			"delete local c.md",
			"forget dir/gone.md",
		]);
		expect(
			summary(plan(local, [], state, { incomplete: { remote: ["Dir"] } })),
		).toEqual(["mkdir remote dir", "delete local c.md"]);
		// Creating folders is idempotent, so it is still planned.
		expect(
			summary(plan(local, [], state, { incomplete: { remote: [""] } })),
		).toEqual(["mkdir remote dir"]);
	});

	it("still copies new files into an incompletely listed side", () => {
		expect(
			summary(plan([file("n.md")], [], {}, { incomplete: { remote: [""] } })),
		).toEqual(["upload n.md (new)"]);
	});
});
