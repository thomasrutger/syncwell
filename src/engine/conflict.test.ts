import { describe, expect, it } from "vitest";
import { type Backend, ConflictError } from "../backends/backend";
import { MemoryBackend } from "../backends/memory/memory-backend";
import {
	conflictCopyName,
	createConflictResolver,
	MAX_NAME_BYTES,
} from "./conflict";
import { type StatePersistence, SyncState } from "./state";
import { SyncEngine } from "./sync";

class MemoryPersistence implements StatePersistence {
	saved: string | null = null;
	async load(): Promise<string | null> {
		return this.saved;
	}
	async save(data: string): Promise<void> {
		this.saved = data;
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

const DATE = "2026-12-30";
const NOW = new Date(2026, 11, 30, 12).getTime();

async function setup(deviceName = "My Mac!") {
	const local = new MemoryBackend({ revisions: false });
	const remote = new MemoryBackend({ mtimePrecisionMs: 1000 });
	const state = await SyncState.load(new MemoryPersistence(), "target");
	const engine = new SyncEngine({
		local,
		remote,
		state,
		conflictResolver: createConflictResolver({ deviceName, now: () => NOW }),
	});
	return { local, remote, state, engine };
}

/** Syncs and checks that nothing failed or stayed pending. */
async function syncClean(engine: SyncEngine) {
	const { execution } = await engine.sync();
	expect(execution?.failed).toEqual([]);
	expect(execution?.pendingConflicts).toEqual([]);
	return execution;
}

describe("conflictCopyName", () => {
	it("inserts the suffix before the extension", () => {
		expect(conflictCopyName("note.md", "Mac", DATE)).toBe(
			"note.conflict-Mac-2026-12-30.md",
		);
		expect(conflictCopyName("a.b.md", "Mac", DATE, "file", 3)).toBe(
			"a.b.conflict-Mac-2026-12-30-3.md",
		);
		expect(conflictCopyName(".gitignore", "Mac", DATE)).toBe(
			".gitignore.conflict-Mac-2026-12-30",
		);
		expect(conflictCopyName("v1.2", "Mac", DATE, "folder")).toBe(
			"v1.2.conflict-Mac-2026-12-30",
		);
	});

	it("fits in 255 UTF-8 bytes without splitting characters", () => {
		const utf8 = (s: string) => new TextEncoder().encode(s).byteLength;
		const ascii = conflictCopyName(
			`${"a".repeat(250)}.md`,
			"Mac",
			DATE,
			"file",
			2,
		);
		expect(utf8(ascii)).toBe(MAX_NAME_BYTES);
		expect(ascii.endsWith(".conflict-Mac-2026-12-30-2.md")).toBe(true);

		// 4-byte emoji (surrogate pairs): no lone surrogate may remain.
		const emoji = conflictCopyName(`${"😀".repeat(70)}.md`, "Mac", DATE);
		expect(utf8(emoji)).toBeLessThanOrEqual(MAX_NAME_BYTES);
		expect(emoji).toMatch(/^(😀)+\.conflict-Mac-2026-12-30\.md$/u);
		expect(emoji).not.toMatch(/\p{Surrogate}/u);

		const longExt = conflictCopyName(`a.${"x".repeat(300)}`, "Mac", DATE);
		expect(utf8(longExt)).toBeLessThanOrEqual(MAX_NAME_BYTES);
		expect(conflictCopyName("note.md", "Mac", DATE)).toBe(
			"note.conflict-Mac-2026-12-30.md",
		);
	});
});

describe("createConflictResolver", () => {
	it("keeps both versions of a file changed on both sides", async () => {
		const { local, remote, state, engine } = await setup();
		await put(local, "dir/a.md", "A");
		await syncClean(engine);
		await put(local, "dir/a.md", "local edit");
		await put(remote, "dir/a.md", "remote edit");

		const execution = await syncClean(engine);

		const copy = "dir/a.conflict-My-Mac-2026-12-30.md";
		expect(execution?.completed.conflict).toBe(1);
		expect(execution?.conflictCopies).toEqual([copy]);
		const expected = {
			dir: "/",
			"dir/a.md": "remote edit",
			[copy]: "local edit",
		};
		expect(await contents(local)).toEqual(expected);
		expect(await contents(remote)).toEqual(expected);
		expect(state.get(copy)).toBeDefined();
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("links files with identical bytes and keeps different ones", async () => {
		const { local, remote, engine } = await setup();
		await put(local, "same.md", "same");
		await put(remote, "same.md", "same");
		await put(local, "diff.md", "one");
		await put(remote, "diff.md", "two");

		const { plan, execution } = await engine.sync();

		expect(plan.filter((a) => a.type === "conflict")).toEqual([
			expect.objectContaining({ path: "diff.md", mayBeIdentical: true }),
			expect.objectContaining({ path: "same.md", mayBeIdentical: true }),
		]);
		expect(execution?.conflictCopies).toEqual([
			"diff.conflict-My-Mac-2026-12-30.md",
		]);
		expect(await contents(local)).toEqual({
			"diff.conflict-My-Mac-2026-12-30.md": "one",
			"diff.md": "two",
			"same.md": "same",
		});
		expect(await contents(remote)).toEqual(await contents(local));
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("avoids existing names on either side, ignoring case", async () => {
		const { local, remote, engine } = await setup("Mac");
		await put(local, "a.md", "local");
		await put(remote, "a.md", "remote");
		await put(local, "A.CONFLICT-mac-2026-12-30.md", "older");
		await put(remote, "a.conflict-Mac-2026-12-30-2.md", "older 2");

		const execution = await syncClean(engine);

		expect(execution?.conflictCopies).toEqual([
			"a.conflict-Mac-2026-12-30-3.md",
		]);
		expect(await contents(local)).toEqual(await contents(remote));
		expect((await contents(local))["a.conflict-Mac-2026-12-30-3.md"]).toBe(
			"local",
		);
	});

	it("moves a file aside when the other side has a folder there", async () => {
		const { local, remote, engine } = await setup("Mac");
		await put(local, "x.md", "file");
		await put(remote, "x.md/y.md", "inside");

		const first = await syncClean(engine);
		expect(first?.conflictCopies).toEqual(["x.conflict-Mac-2026-12-30.md"]);
		await syncClean(engine);

		const expected = {
			"x.conflict-Mac-2026-12-30.md": "file",
			"x.md": "/",
			"x.md/y.md": "inside",
		};
		expect(await contents(local)).toEqual(expected);
		expect(await contents(remote)).toEqual(expected);
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("renames a name that would collide in case on the other side", async () => {
		const { local, remote, engine } = await setup("Mac");
		await put(local, "Note.md", "upper");
		await put(local, "note.md", "lower");
		await put(local, "Dir/a.md", "upper dir");
		await put(local, "dir/b.md", "lower dir");

		const first = await syncClean(engine);
		expect(first?.conflictCopies).toEqual([
			"dir.conflict-Mac-2026-12-30",
			"note.conflict-Mac-2026-12-30.md",
		]);
		await syncClean(engine);

		const expected = {
			Dir: "/",
			"Dir/a.md": "upper dir",
			"Note.md": "upper",
			"dir.conflict-Mac-2026-12-30": "/",
			"dir.conflict-Mac-2026-12-30/b.md": "lower dir",
			"note.conflict-Mac-2026-12-30.md": "lower",
		};
		expect(await contents(local)).toEqual(expected);
		expect(await contents(remote)).toEqual(expected);
		expect((await engine.sync()).plan).toEqual([]);
	});

	it.each([
		["the local replace of the original", "local"],
		["every remote write", "remote"],
	] as const)("reuses its copy when %s fails for 3 syncs", async (_, side) => {
		const { local, remote, state, engine } = await setup("Mac");
		await put(local, "a.md", "A");
		await syncClean(engine);
		await put(local, "a.md", "local edit");
		await put(remote, "a.md", "remote edit");
		const before = state.get("a.md");
		const backend = side === "local" ? local : remote;
		const write = backend.write.bind(backend);
		backend.write = async (path, data, options) => {
			if (side === "remote" || path === "a.md") {
				throw new ConflictError("edited meanwhile");
			}
			return write(path, data, options);
		};

		for (let i = 0; i < 3; i++) {
			const { execution } = await engine.sync();
			expect(execution?.failed.length).toBeGreaterThan(0);
			expect(state.get("a.md")).toEqual(before);
			expect((await contents(local))["a.md"]).toBe("local edit");
			expect((await contents(remote))["a.md"]).toBe("remote edit");
		}
		backend.write = write;
		const execution = await syncClean(engine);

		const copy = "a.conflict-Mac-2026-12-30.md";
		expect(execution?.conflictCopies).toEqual([copy]);
		const expected = { "a.md": "remote edit", [copy]: "local edit" };
		expect(await contents(local)).toEqual(expected);
		expect(await contents(remote)).toEqual(expected);
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("does not reuse a copy name holding other bytes", async () => {
		const { local, remote, engine } = await setup("Mac");
		await put(local, "a.md", "local");
		await put(remote, "a.md", "remote");
		await put(local, "a.conflict-Mac-2026-12-30.md", "older");

		const execution = await syncClean(engine);

		expect(execution?.conflictCopies).toEqual([
			"a.conflict-Mac-2026-12-30-2.md",
		]);
		expect((await contents(remote))["a.conflict-Mac-2026-12-30.md"]).toBe(
			"older",
		);
	});

	it("does not record a file that changed while it was read", async () => {
		const { local, remote, state, engine } = await setup("Mac");
		await put(local, "a.md", "local");
		await put(remote, "a.md", "remote");
		const read = remote.read.bind(remote);
		remote.read = async (path) => {
			const data = await read(path);
			await put(remote, path, "edited while reading");
			return data;
		};

		const { execution } = await engine.sync();

		expect(execution?.failed[0]?.reason).toBe("changed");
		expect(state.get("a.md")).toBeUndefined();
		expect((await contents(local))["a.md"]).toBe("local");
		expect((await contents(remote))["a.md"]).toBe("edited while reading");
	});
});
