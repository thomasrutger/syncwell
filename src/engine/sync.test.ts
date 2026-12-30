import { describe, expect, it } from "vitest";
import {
	AuthError,
	type Backend,
	NetworkError,
	OtherBackendError,
} from "../backends/backend";
import { KDriveBusyError } from "../backends/kdrive/kdrive-backend";
import { MemoryBackend } from "../backends/memory/memory-backend";
import type { ConflictResolver } from "./execute";
import { createIgnoreMatcher } from "./ignore";
import type { PlanAction } from "./plan";
import { checkSafety } from "./safety";
import { type StatePersistence, SyncState, snapshotOf } from "./state";
import { SyncEngine, SyncInProgressError } from "./sync";

class MemoryPersistence implements StatePersistence {
	saved: string | null = null;
	saves = 0;
	async load(): Promise<string | null> {
		return this.saved;
	}
	async save(data: string): Promise<void> {
		this.saved = data;
		this.saves++;
	}
}

const bytes = (text: string): ArrayBuffer =>
	new TextEncoder().encode(text).buffer as ArrayBuffer;

/** Every entry of a backend: file content, or `"/"` for folders. */
async function contents(backend: Backend): Promise<Record<string, string>> {
	const result: Record<string, string> = {};
	const entries = (await backend.listAll?.()) ?? [];
	for (const entry of entries.sort((a, b) => (a.path < b.path ? -1 : 1))) {
		result[entry.path] =
			entry.kind === "folder"
				? "/"
				: new TextDecoder().decode(await backend.read(entry.path));
	}
	return result;
}

let clock = 1_000_000;
async function put(backend: Backend, path: string, text: string) {
	clock += 10_000;
	const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
	if (parent) await backend.mkdir(parent);
	return backend.write(path, bytes(text), { mtime: clock });
}

/** Test stand-in for #11: links byte-identical files, else keeps pending. */
const compareBytes: ConflictResolver = {
	async resolve(action, { local, remote }) {
		if (action.mayBeIdentical && action.local && action.remote) {
			const [l, r] = await Promise.all([
				local.read(action.local.path),
				remote.read(action.remote.path),
			]);
			if (Buffer.from(l).equals(Buffer.from(r))) {
				return {
					resolved: true,
					updates: [
						{
							type: "set",
							path: action.path,
							file: {
								local: snapshotOf(action.local),
								remote: snapshotOf(action.remote),
							},
						},
					],
				};
			}
		}
		return { resolved: false };
	},
};

async function setup(
	options: { flushEvery?: number; conflictResolver?: ConflictResolver } = {},
) {
	const local = new MemoryBackend({ revisions: false });
	const remote = new MemoryBackend({ mtimePrecisionMs: 1000 });
	const persistence = new MemoryPersistence();
	const state = await SyncState.load(persistence, "target", {
		flushEvery: options.flushEvery,
	});
	const engine = new SyncEngine({
		local,
		remote,
		state,
		conflictResolver: options.conflictResolver,
	});
	return { local, remote, persistence, state, engine };
}

/** A synced baseline with `a.md`, `b.md` and `dir/c.md` on both sides. */
async function synced(options: Parameters<typeof setup>[0] = {}) {
	const ctx = await setup(options);
	await put(ctx.local, "a.md", "A");
	await put(ctx.local, "b.md", "B");
	await put(ctx.local, "dir/c.md", "C");
	const { execution } = await ctx.engine.sync();
	expect(execution?.failed).toEqual([]);
	return ctx;
}

const types = (plan: readonly PlanAction[]) =>
	plan.map(
		(a) =>
			`${a.type} ${"side" in a ? `${a.side} ` : ""}${a.type === "rename" ? a.to : a.path}`,
	);

describe("executePlan", () => {
	it("copies new files both ways, records them and converges", async () => {
		const { local, remote, state, engine, persistence } = await setup();
		await put(local, "notes/a.md", "local A");
		await put(remote, "b.md", "remote B");

		const { execution } = await engine.sync();

		expect(execution?.completed).toMatchObject({
			mkdir: 1,
			upload: 1,
			download: 1,
		});
		expect(execution?.failed).toEqual([]);
		expect(execution?.aborted).toBeNull();
		expect(await contents(local)).toEqual(await contents(remote));
		expect(state.get("notes/a.md")?.remote.revision).toBeDefined();
		expect(JSON.parse(persistence.saved ?? "{}").files).toHaveProperty("b.md");
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("propagates edits and deletes to the trash", async () => {
		const { local, remote, state, engine } = await synced();
		await put(local, "a.md", "A2");
		await put(remote, "b.md", "B2");
		await local.delete("dir/c.md");
		await local.delete("dir");

		const { execution } = await engine.sync();

		expect(execution?.completed).toMatchObject({
			upload: 1,
			download: 1,
			delete: 2,
		});
		expect(await contents(remote)).toEqual({ "a.md": "A2", "b.md": "B2" });
		expect(await contents(local)).toEqual({ "a.md": "A2", "b.md": "B2" });
		expect(remote.trash.map((t) => t.entry.path)).toEqual(["dir/c.md", "dir"]);
		expect(state.get("dir/c.md")).toBeUndefined();
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("never overwrites a file that changed after listing", async () => {
		const { local, remote, state, engine } = await synced();
		await put(local, "a.md", "local edit");
		await put(local, "b.md", "local edit B");
		const before = state.get("a.md");

		const { execution } = await engine.sync({
			beforeExecute: async () => {
				// A concurrent remote edit between listing and execution.
				await put(remote, "a.md", "remote edit");
			},
		});

		expect(execution?.failed).toEqual([
			expect.objectContaining({
				reason: "changed",
				action: expect.objectContaining({ type: "upload", path: "a.md" }),
			}),
		]);
		expect(execution?.completed.upload).toBe(1);
		expect(await contents(remote)).toMatchObject({
			"a.md": "remote edit",
			"b.md": "local edit B",
		});
		expect(state.get("a.md")).toEqual(before);

		// The next sync sees both changed: a conflict, still nothing lost.
		const next = await engine.sync();
		expect(next.execution?.pendingConflicts.map((c) => c.path)).toEqual([
			"a.md",
		]);
		expect((await contents(local))["a.md"]).toBe("local edit");
		expect((await contents(remote))["a.md"]).toBe("remote edit");
	});

	it("does not delete a file that changed after listing", async () => {
		const { local, remote, engine } = await synced();
		await local.delete("a.md");
		const { execution } = await engine.sync({
			beforeExecute: async () => {
				await put(remote, "a.md", "remote edit");
			},
		});
		expect(execution?.failed[0]?.reason).toBe("changed");
		expect(remote.trash).toEqual([]);
		// Next sync restores the edited version locally.
		await engine.sync();
		expect((await contents(local))["a.md"]).toBe("remote edit");
	});

	it("continues after a failed action and retries it next sync", async () => {
		const { local, remote, state, engine } = await synced();
		await put(local, "a.md", "A2");
		await put(local, "b.md", "B2");
		remote.failNext("write", new OtherBackendError("disk full"));

		const { execution } = await engine.sync();

		expect(execution?.failed).toHaveLength(1);
		expect(execution?.failed[0]).toMatchObject({ reason: "error" });
		expect(execution?.completed.upload).toBe(1);
		expect(execution?.aborted).toBeNull();
		const failed = execution?.failed[0]?.action;
		expect(failed?.type).toBe("upload");
		if (failed?.type === "upload") {
			expect(state.get(failed.path)?.local.size).toBe(1);
		}

		const retry = await engine.sync();
		expect(retry.execution?.completed.upload).toBe(1);
		expect(await contents(remote)).toMatchObject({
			"a.md": "A2",
			"b.md": "B2",
		});
	});

	it.each([
		["NetworkError", new NetworkError("offline")],
		["KDriveBusyError", new KDriveBusyError("busy")],
		["AuthError", new AuthError("token revoked")],
	])("aborts the run cleanly on %s and resumes next sync", async (_, error) => {
		const { local, remote, engine, persistence } = await synced();
		await put(local, "a.md", "A2");
		await put(local, "b.md", "B2");
		await put(local, "new.md", "N");
		const saves = persistence.saves;
		remote.failNext("write", error);

		const { execution } = await engine.sync();

		expect(execution?.aborted?.error).toBe(error);
		expect(execution?.aborted?.action?.type).toBe("upload");
		expect(execution?.completed.upload).toBe(0);
		expect(remote.calls("write")).toBe(4); // 3 from baseline + 1 failed
		expect(persistence.saves).toBe(saves); // nothing changed, nothing saved

		const resumed = await engine.sync();
		expect(resumed.execution?.completed.upload).toBe(3);
		expect(await contents(remote)).toEqual(await contents(local));
	});

	it("aborts when the state cannot be saved", async () => {
		const ctx = await synced({ flushEvery: 1 });
		await put(ctx.local, "a.md", "A2");
		await put(ctx.local, "b.md", "B2");
		const failure = new Error("storage full");
		ctx.persistence.save = async () => {
			throw failure;
		};
		const { execution } = await ctx.engine.sync();
		expect(execution?.aborted?.error).toBe(failure);
		expect(execution?.completed.upload).toBe(1);
		expect(ctx.remote.calls("write")).toBe(4);
	});

	it("keeps the state of a failed folder rename for the next sync", async () => {
		const { local, remote, state, engine } = await synced();
		await remote.rename("dir", "Dir");
		local.failNext("rename", new OtherBackendError("locked"));

		const { execution } = await engine.sync();

		expect(
			execution?.failed.map((f) => `${f.reason} ${types([f.action])[0]}`),
		).toEqual([
			"error rename local Dir",
			"dependency link Dir/c.md",
			"dependency forget dir/c.md",
		]);
		expect(state.get("dir/c.md")).toBeDefined();

		// Retried as the same rename, not undone on the remote.
		const retry = await engine.sync();
		expect(types(retry.plan)).toEqual([
			"rename local Dir",
			"link Dir/c.md",
			"forget dir/c.md",
		]);
		expect(retry.execution?.failed).toEqual([]);
		expect(Object.keys(await contents(local))).toContain("Dir/c.md");
		expect(state.get("dir/c.md")).toBeUndefined();
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("skips everything on a file's names when its rename fails", async () => {
		const { local, remote, state, engine } = await synced();
		await local.rename("a.md", "A.md");
		remote.failNext("rename", new OtherBackendError("locked"));

		const { execution } = await engine.sync();

		expect(
			execution?.failed.map((f) => `${f.reason} ${types([f.action])[0]}`),
		).toEqual([
			"error rename remote A.md",
			"dependency link A.md",
			"dependency forget a.md",
		]);
		expect(state.get("a.md")).toBeDefined();
		expect(state.get("A.md")).toBeUndefined();

		const retry = await engine.sync();
		expect(retry.execution?.failed).toEqual([]);
		expect(retry.execution?.completed.delete).toBe(0);
		expect(await contents(remote)).toMatchObject({ "A.md": "A" });
		expect(await contents(local)).toMatchObject({ "A.md": "A" });
		expect(local.trash).toEqual([]);
		expect(remote.trash).toEqual([]);
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("never deletes on a name that has a second state record", async () => {
		const { local, remote, state, engine } = await synced();
		const record = state.get("a.md");
		if (record) await state.set("A.md", record);
		await local.delete("a.md");

		const { execution } = await engine.sync();

		expect(execution?.completed.delete).toBe(0);
		expect(execution?.failed.map((f) => f.action.type)).toContain("delete");
		expect(remote.trash).toEqual([]);
		expect((await contents(remote))["a.md"]).toBe("A");
	});

	it("does not record an upload whose source changed meanwhile", async () => {
		const { local, remote, state } = await synced();
		// The vault reports ms but only promises 2 s precision.
		const vault: Backend = {
			mtimePrecisionMs: 2000,
			list: (p) => local.list(p),
			listAll: () => local.listAll?.() ?? Promise.resolve([]),
			stat: (p) => local.stat(p),
			read: (p) => local.read(p),
			write: (p, d, o) => local.write(p, d, o),
			mkdir: (p) => local.mkdir(p),
			rename: (f, t, o) => local.rename(f, t, o),
			delete: (p, o) => local.delete(p, o),
			checkConnection: () => local.checkConnection(),
		};
		const engine = new SyncEngine({ local: vault, remote, state });
		const listed = await put(local, "a.md", "A2");
		const before = state.get("a.md");
		const read = local.read.bind(local);
		local.read = async (path) => {
			const data = await read(path);
			// A same-size edit within the precision window, during upload.
			await local.write(path, bytes("A3"), { mtime: listed.mtime + 500 });
			return data;
		};

		const { execution } = await engine.sync();

		expect(execution?.failed).toEqual([
			expect.objectContaining({
				reason: "changed",
				action: expect.objectContaining({ type: "upload", path: "a.md" }),
			}),
		]);
		expect(state.get("a.md")).toEqual(before);
		local.read = read;
		const next = await engine.sync();
		expect(next.execution?.pendingConflicts.map((c) => c.path)).toEqual([
			"a.md",
		]);
		expect((await contents(local))["a.md"]).toBe("A3");
	});

	it("keeps the old record when the transfer under a new name fails", async () => {
		const { local, remote, state, engine } = await synced();
		await local.rename("a.md", "A.md");
		await put(local, "A.md", "A2");
		remote.failNext("write", new OtherBackendError("disk full"));

		const { execution } = await engine.sync();

		expect(
			execution?.failed.map((f) => `${f.reason} ${types([f.action])[0]}`),
		).toEqual(["error upload A.md", "dependency forget a.md"]);
		expect(state.get("a.md")).toBeDefined();
		await engine.sync();
		expect(await contents(remote)).toMatchObject({ "A.md": "A2" });
		expect(remote.trash).toEqual([]);
	});

	it("does not record a downloaded file that changed right after writing", async () => {
		const { local, remote, state, engine } = await synced();
		await put(remote, "b.md", "B2");
		const before = state.get("b.md");
		const write = local.write.bind(local);
		local.write = async (path, data, options) => {
			const entry = await write(path, data, options);
			await write(path, bytes("user edit"), { mtime: options.mtime + 7000 });
			return entry;
		};

		const { execution } = await engine.sync();

		expect(execution?.failed).toEqual([
			expect.objectContaining({
				reason: "changed",
				action: expect.objectContaining({ type: "download", path: "b.md" }),
			}),
		]);
		expect(state.get("b.md")).toEqual(before);
		// The edit is seen next time and kept, not overwritten.
		const next = await engine.sync();
		expect(next.execution?.pendingConflicts.map((c) => c.path)).toEqual([
			"b.md",
		]);
		expect((await contents(local))["b.md"]).toBe("user edit");
	});

	it("does not trash a folder that gets a child right before deleting", async () => {
		const { local, remote, engine } = await synced();
		await local.delete("dir");
		const list = remote.list.bind(remote);
		const { execution } = await engine.sync({
			beforeExecute: () => {
				// The executor's own check sees an empty folder; a child
				// appears just before the delete itself.
				remote.list = async (folder) => {
					const entries = await list(folder);
					await put(remote, "dir/late.md", "late");
					return entries.filter((e) => e.path !== "dir/late.md");
				};
				return true;
			},
		});
		expect(execution?.skipped).toEqual([
			expect.objectContaining({ reason: "not-empty" }),
		]);
		expect(remote.trash.map((t) => t.entry.path)).toEqual(["dir/c.md"]);
		expect((await contents(remote))["dir/late.md"]).toBe("late");
	});

	it("ignores progress callback errors and still saves the state", async () => {
		const { local, persistence, engine } = await setup();
		await put(local, "a.md", "A");
		await put(local, "b.md", "B");
		const { execution } = await engine.sync({
			onProgress: () => {
				throw new Error("UI gone");
			},
		});
		expect(execution?.completed.upload).toBe(2);
		expect(JSON.parse(persistence.saved ?? "{}").files).toHaveProperty("b.md");
	});

	it("deletes folders only when empty", async () => {
		const { local, remote, engine } = await synced();
		await local.delete("dir");
		const { execution } = await engine.sync({
			beforeExecute: async () => {
				// Appears remotely after listing.
				await put(remote, "dir/late.md", "late");
			},
		});
		expect(execution?.completed.delete).toBe(1);
		expect(execution?.skipped).toEqual([
			expect.objectContaining({
				reason: "not-empty",
				action: expect.objectContaining({ path: "dir", kind: "folder" }),
			}),
		]);
		expect(await contents(remote)).toMatchObject({
			dir: "/",
			"dir/late.md": "late",
		});
		expect(remote.trash.map((t) => t.entry.path)).toEqual(["dir/c.md"]);
	});

	it("skips actions inside a folder that could not be created", async () => {
		const { local, remote, engine } = await setup();
		await put(local, "x/y/a.md", "A");
		await put(local, "top.md", "T");
		remote.failNext("mkdir", new OtherBackendError("nope"));

		const { execution } = await engine.sync();

		expect(
			execution?.failed.map((f) => `${f.reason} ${f.action.type}`),
		).toEqual(["error mkdir", "dependency mkdir", "dependency upload"]);
		expect(await contents(remote)).toEqual({ "top.md": "T" });
		await engine.sync();
		expect(await contents(remote)).toEqual(await contents(local));
	});

	it("keeps both sides of a conflict untouched by default", async () => {
		const { local, remote, state, engine } = await synced();
		await put(local, "a.md", "local");
		await put(remote, "a.md", "remote");
		const before = state.get("a.md");

		const { execution } = await engine.sync();

		expect(execution?.pendingConflicts).toEqual([
			expect.objectContaining({ path: "a.md", reason: "both-changed" }),
		]);
		expect(execution?.skipped[0]?.reason).toBe("conflict-pending");
		expect(execution?.completed.conflict).toBe(0);
		expect((await contents(local))["a.md"]).toBe("local");
		expect((await contents(remote))["a.md"]).toBe("remote");
		expect(state.get("a.md")).toEqual(before);
	});

	it("applies the state updates of a conflict resolver", async () => {
		const { local, remote, state, engine } = await setup({
			conflictResolver: compareBytes,
		});
		await put(local, "same.md", "same");
		await put(remote, "same.md", "same");
		await put(local, "diff.md", "one");
		await put(remote, "diff.md", "two");

		const { execution } = await engine.sync();

		expect(execution?.completed.conflict).toBe(1);
		expect(state.get("same.md")).toBeDefined();
		expect(execution?.pendingConflicts.map((c) => c.path)).toEqual(["diff.md"]);
		expect(state.get("diff.md")).toBeUndefined();
	});

	it("renames case variants and records the result", async () => {
		const { local, remote, state, engine } = await synced();
		await local.rename("a.md", "A.md");

		const { execution } = await engine.sync();

		expect(execution?.failed).toEqual([]);
		expect(Object.keys(await contents(remote))).toContain("A.md");
		expect(state.get("A.md")).toBeDefined();
		expect(state.get("a.md")).toBeUndefined();
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("stops before the next action when the signal is aborted", async () => {
		const { local, remote, engine } = await setup();
		await put(local, "a.md", "A");
		await put(local, "b.md", "B");
		const controller = new AbortController();
		const { execution } = await engine.sync({
			signal: controller.signal,
			onProgress: () => controller.abort("unload"),
		});
		expect(execution?.aborted?.error).toBe("unload");
		expect(Object.keys(await contents(remote))).toHaveLength(1);
	});

	it("reports progress for every action", async () => {
		const { local, engine } = await setup();
		await put(local, "a.md", "A");
		await put(local, "b.md", "B");
		const progress: string[] = [];
		await engine.sync({ onProgress: (d, t) => progress.push(`${d}/${t}`) });
		expect(progress).toEqual(["1/2", "2/2"]);
	});
});

describe("crash safety", () => {
	/** Lets the given number of mutating calls through, then hangs forever. */
	function crashAfter(backends: MemoryBackend[], budget: number) {
		let left = budget;
		for (const backend of backends) {
			for (const op of ["write", "mkdir", "rename", "delete"] as const) {
				const original = backend[op].bind(backend) as (
					...args: unknown[]
				) => Promise<unknown>;
				(backend as unknown as Record<string, unknown>)[op] = (
					...args: unknown[]
				) => (left-- > 0 ? original(...args) : new Promise(() => {}));
			}
		}
		return () => {
			for (const backend of backends) {
				for (const op of ["write", "mkdir", "rename", "delete"] as const) {
					delete (backend as unknown as Record<string, unknown>)[op];
				}
			}
		};
	}

	async function scenario() {
		const ctx = await synced({ flushEvery: 2, conflictResolver: compareBytes });
		await put(ctx.local, "a.md", "A2"); // upload
		await put(ctx.remote, "b.md", "B2"); // download
		await ctx.local.delete("dir/c.md"); // delete remote
		await put(ctx.local, "new/n.md", "N"); // mkdir + upload
		await put(ctx.remote, "r.md", "R"); // download
		return ctx;
	}

	const expected = {
		"a.md": "A2",
		"b.md": "B2",
		dir: "/",
		new: "/",
		"new/n.md": "N",
		"r.md": "R",
	};

	it("never deletes or loses data when interrupted at any point", async () => {
		const total = 7; // more than the 6 mutating calls the sync makes
		for (let budget = 0; budget <= total; budget++) {
			const { local, remote, persistence } = await scenario();
			const restore = crashAfter([local, remote], budget);
			const state = await SyncState.load(persistence, "target", {
				flushEvery: 2,
			});
			void new SyncEngine({ local, remote, state }).sync();
			await new Promise((resolve) => setTimeout(resolve, 0));
			restore();

			// Restart: reload whatever state was saved before the crash.
			const reloaded = await SyncState.load(persistence, "target", {
				flushEvery: 2,
			});
			const engine = new SyncEngine({
				local,
				remote,
				state: reloaded,
				conflictResolver: compareBytes,
			});
			const resumed = await engine.sync();

			expect(resumed.execution?.failed, `budget ${budget}`).toEqual([]);
			expect(resumed.execution?.pendingConflicts).toEqual([]);
			expect(await contents(local), `budget ${budget}`).toEqual(expected);
			expect(await contents(remote)).toEqual(expected);
			// Only the user's own delete; nothing trashed by the sync.
			expect(local.trash.map((t) => t.entry.path)).toEqual(["dir/c.md"]);
			expect(remote.trash.map((t) => t.entry.path)).toEqual(["dir/c.md"]);
			expect((await engine.sync()).plan, `budget ${budget}`).toEqual([]);
		}
	});

	it("saves the state periodically during a run", async () => {
		const { local, persistence, engine } = await setup({ flushEvery: 2 });
		for (const name of ["a", "b", "c", "d", "e"]) {
			await put(local, `${name}.md`, name);
		}
		const savesDuring: number[] = [];
		await engine.sync({
			onProgress: () => savesDuring.push(persistence.saves),
		});
		expect(savesDuring).toEqual([0, 1, 1, 2, 2]);
		expect(persistence.saves).toBe(3);
	});
});

describe("SyncEngine", () => {
	it("shares the lock between engines with the same lock key", async () => {
		const { local, remote, state } = await setup();
		await put(local, "a.md", "A");
		remote.setDelay("write", 5);
		const options = { local, remote, state, lockKey: "vault/state.json" };
		const first = new SyncEngine(options).sync();
		const other = new SyncEngine(options);
		expect(other.isRunning).toBe(true);
		await expect(other.sync()).rejects.toBeInstanceOf(SyncInProgressError);
		await first;
		expect(other.isRunning).toBe(false);
	});

	it("runs only one sync at a time", async () => {
		const { local, remote, state, engine } = await setup();
		await put(local, "a.md", "A");
		remote.setDelay("write", 5);

		const first = engine.sync();
		expect(engine.isRunning).toBe(true);
		await expect(engine.sync()).rejects.toBeInstanceOf(SyncInProgressError);
		// Another engine on the same state object shares the lock by default.
		await expect(
			new SyncEngine({ local, remote, state }).sync(),
		).rejects.toBeInstanceOf(SyncInProgressError);
		await first;
		expect(engine.isRunning).toBe(false);
		expect(remote.calls("write")).toBe(1);
		await expect(engine.sync()).resolves.toMatchObject({ plan: [] });
	});

	it("releases the lock when listing fails, without planning", async () => {
		const { remote, engine } = await synced();
		remote.failNext("listAll", new NetworkError("offline"));
		await expect(engine.sync()).rejects.toBeInstanceOf(NetworkError);
		expect(engine.isRunning).toBe(false);
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("does not execute when beforeExecute returns false", async () => {
		const { local, remote, engine } = await synced();
		await local.delete("a.md");
		await put(local, "z.md", "Z");
		let seen: string[] = [];
		const result = await engine.sync({
			beforeExecute: (plan) => {
				seen = types(plan);
				return false;
			},
		});
		expect(seen).toEqual(["upload z.md", "delete remote a.md"]);
		expect(result.execution).toBeNull();
		expect(remote.trash).toEqual([]);
		expect(Object.keys(await contents(remote))).not.toContain("z.md");
	});

	it("gives beforeExecute the listings and the state count for the safety brake", async () => {
		const { local, remote, engine } = await synced();
		for (const path of ["a.md", "b.md", "dir/c.md"]) await local.delete(path);
		let trip: ReturnType<typeof checkSafety> | undefined;
		const result = await engine.sync({
			beforeExecute: (plan, context) => {
				expect(context.stateFiles).toBe(3);
				expect(context.remote.filter((e) => e.kind === "file")).toHaveLength(3);
				trip = checkSafety(plan, context);
				return trip.ok;
			},
		});
		expect(trip?.ok).toBe(false);
		expect(result.execution).toBeNull();
		expect(remote.trash).toEqual([]);
	});

	it("leaves ignored entries out on both sides", async () => {
		const local = new MemoryBackend();
		const remote = new MemoryBackend();
		const state = await SyncState.load(new MemoryPersistence(), "target");
		const engine = new SyncEngine({
			local,
			remote,
			state,
			ignore: createIgnoreMatcher({ userPatterns: ["private/"] }),
		});
		await put(local, "private/secret.md", "S");
		await put(local, "note.md", "N");
		await engine.sync();
		expect(await contents(remote)).toEqual({ "note.md": "N" });
	});
});
