import { describe, expect, it } from "vitest";
import {
	AdapterStatePersistence,
	STATE_SCHEMA_VERSION,
	type StateAdapter,
	type StatePersistence,
	StateVersionError,
	type SyncedFile,
	SyncState,
	snapshotOf,
	stateFilePaths,
	statePath,
} from "./state";

const TARGET = "kdrive:1:/Vault";

const synced = (n: number): SyncedFile => ({
	local: { size: n, mtime: 1000 + n },
	remote: { size: n, mtime: 2000, revision: `r${n}`, id: `${n}` },
});

class MemoryPersistence implements StatePersistence {
	saves = 0;
	constructor(public data: string | null = null) {}
	async load(): Promise<string | null> {
		return this.data;
	}
	async save(data: string): Promise<void> {
		this.saves++;
		this.data = data;
	}
}

class MemoryAdapter implements StateAdapter {
	files = new Map<string, string>();
	failRename = false;
	async exists(path: string): Promise<boolean> {
		return this.files.has(path);
	}
	async read(path: string): Promise<string> {
		const data = this.files.get(path);
		if (data === undefined) throw new Error(`missing ${path}`);
		return data;
	}
	async write(path: string, data: string): Promise<void> {
		this.files.set(path, data);
	}
	async remove(path: string): Promise<void> {
		this.files.delete(path);
	}
	async rename(from: string, to: string): Promise<void> {
		if (this.failRename) throw new Error("crash");
		if (this.files.has(to)) throw new Error("Destination exists");
		this.files.set(to, await this.read(from));
		this.files.delete(from);
	}
}

describe("SyncState", () => {
	it("round-trips files and cursor through persistence", async () => {
		const persistence = new MemoryPersistence();
		const state = await SyncState.load(persistence, TARGET);
		expect(state.emptyReason).toBe("missing");
		await state.set("a.md", synced(1));
		await state.set("__proto__", synced(3));
		await state.set("b.md", synced(2));
		await state.delete("b.md");
		state.setCursor("c1");
		await state.flush();

		const reloaded = await SyncState.load(persistence, TARGET);
		expect(reloaded.emptyReason).toBeNull();
		expect(reloaded.get("a.md")).toEqual(synced(1));
		expect(reloaded.get("__proto__")).toEqual(synced(3));
		expect(reloaded.get("b.md")).toBeUndefined();
		expect(reloaded.cursor).toBe("c1");
	});

	it("saves periodically so an interrupted sync keeps most progress", async () => {
		const persistence = new MemoryPersistence();
		const state = await SyncState.load(persistence, TARGET, {
			flushEvery: 2,
		});
		await state.set("a.md", synced(1));
		expect(persistence.saves).toBe(0);
		await state.set("b.md", synced(2));
		await state.set("c.md", synced(3));
		expect(persistence.saves).toBe(1);

		// Simulate a crash: the new path c.md was never flushed.
		const resumed = await SyncState.load(persistence, TARGET);
		expect(resumed.get("b.md")).toEqual(synced(2));
		expect(resumed.get("c.md")).toBeUndefined();
	});

	it("keeps the previous record when an update was not flushed", async () => {
		const persistence = new MemoryPersistence();
		const state = await SyncState.load(persistence, TARGET);
		await state.set("a.md", synced(1));
		await state.set("b.md", synced(2));
		await state.flush();
		await state.set("a.md", synced(5));
		await state.delete("b.md");

		// Simulate a crash before the next flush.
		const resumed = await SyncState.load(persistence, TARGET);
		expect(resumed.get("a.md")).toEqual(synced(1));
		expect(resumed.get("b.md")).toEqual(synced(2));
	});

	it("saves again for changes made while a save is in flight", async () => {
		const persistence = new MemoryPersistence();
		const save = persistence.save.bind(persistence);
		let release = () => {};
		persistence.save = (data) =>
			new Promise<void>((resolve) => {
				release = () => resolve(save(data));
			});
		const state = await SyncState.load(persistence, TARGET);
		await state.set("a.md", synced(1));
		const first = state.flush();
		await new Promise((resolve) => setTimeout(resolve, 0));
		await state.set("b.md", synced(2));
		release();
		await first;
		expect(persistence.saves).toBe(1);
		const afterFirst = await SyncState.load(persistence, TARGET);
		expect(afterFirst.get("b.md")).toBeUndefined();

		persistence.save = save;
		await state.flush();
		expect(persistence.saves).toBe(2);
		const afterSecond = await SyncState.load(persistence, TARGET);
		expect(afterSecond.get("b.md")).toEqual(synced(2));
	});

	it("serialises concurrent flushes and saves each change once", async () => {
		const persistence = new MemoryPersistence();
		const state = await SyncState.load(persistence, TARGET);
		await state.set("a.md", synced(1));
		await Promise.all([state.flush(), state.flush(), state.flush()]);
		expect(persistence.saves).toBe(1);
	});

	it("does not save when nothing changed", async () => {
		const persistence = new MemoryPersistence();
		const state = await SyncState.load(persistence, TARGET);
		await state.delete("missing.md");
		await state.flush();
		expect(persistence.saves).toBe(0);
	});

	it.each([
		["corrupt", "{not json"],
		["corrupt", "[]"],
		["corrupt", JSON.stringify({ version: 1, target: TARGET, files: null })],
		[
			"corrupt",
			JSON.stringify({
				version: 1,
				target: TARGET,
				files: { "a.md": { local: { size: "1", mtime: 1 }, remote: {} } },
			}),
		],
		["old-version", JSON.stringify({ version: 0, target: TARGET, files: {} })],
		[
			"other-target",
			JSON.stringify({ version: 1, target: "other", files: {} }),
		],
	])("treats %s state as a first sync: %s", async (reason, raw) => {
		const state = await SyncState.load(new MemoryPersistence(raw), TARGET);
		expect(state.emptyReason).toBe(reason);
		expect(state.isEmpty).toBe(true);
		expect(state.cursor).toBeUndefined();
	});

	it("refuses state from a newer schema version without overwriting it", async () => {
		const raw = JSON.stringify({
			version: STATE_SCHEMA_VERSION + 1,
			target: TARGET,
			files: {},
		});
		const persistence = new MemoryPersistence(raw);
		await expect(SyncState.load(persistence, TARGET)).rejects.toBeInstanceOf(
			StateVersionError,
		);
		expect(persistence.saves).toBe(0);
		expect(persistence.data).toBe(raw);
	});

	it("propagates read errors instead of starting empty", async () => {
		const persistence: StatePersistence = {
			load: () => Promise.reject(new Error("io")),
			save: () => Promise.resolve(),
		};
		await expect(SyncState.load(persistence, TARGET)).rejects.toThrow("io");
	});

	it("keeps changes pending when a save fails", async () => {
		const persistence = new MemoryPersistence();
		const save = persistence.save.bind(persistence);
		persistence.save = () => Promise.reject(new Error("disk full"));
		const state = await SyncState.load(persistence, TARGET);
		await state.set("a.md", synced(1));
		await expect(state.flush()).rejects.toThrow("disk full");
		persistence.save = save;
		await state.flush();
		expect(persistence.saves).toBe(1);
	});
});

describe("snapshotOf", () => {
	it("keeps only defined snapshot fields", () => {
		expect(
			snapshotOf({ path: "a", kind: "file", size: 1, mtime: 2, hash: "h" }),
		).toEqual({ size: 1, mtime: 2, hash: "h" });
	});
});

describe("state file paths", () => {
	it("names the state file and its temporary sibling", () => {
		const dir = ".obsidian/plugins/syncwell";
		expect(statePath(dir)).toBe(`${dir}/state.json`);
		expect(stateFilePaths(dir)).toEqual([
			`${dir}/state.json`,
			`${dir}/state.json.tmp`,
		]);
	});
});

describe("AdapterStatePersistence", () => {
	const PATH = ".obsidian/plugins/syncwell/state.json";
	const stateJson = (target: string) =>
		JSON.stringify({ version: 1, target, files: {} });

	it("writes via a temporary file and replaces the old state", async () => {
		const adapter = new MemoryAdapter();
		const persistence = new AdapterStatePersistence(adapter, PATH);
		expect(await persistence.load()).toBeNull();
		await persistence.save(stateJson("one"));
		await persistence.save(stateJson("two"));
		expect(await persistence.load()).toBe(stateJson("two"));
		expect([...adapter.files.keys()]).toEqual([PATH]);
	});

	it("keeps the old state when interrupted before the swap", async () => {
		const adapter = new MemoryAdapter();
		const persistence = new AdapterStatePersistence(adapter, PATH);
		await persistence.save(stateJson("old"));
		adapter.write = async () => {
			throw new Error("crash");
		};
		await expect(persistence.save(stateJson("new"))).rejects.toThrow();
		expect(await persistence.load()).toBe(stateJson("old"));
	});

	it("recovers the temporary file when interrupted during the swap", async () => {
		const adapter = new MemoryAdapter();
		const persistence = new AdapterStatePersistence(adapter, PATH);
		await persistence.save(stateJson("old"));
		adapter.failRename = true;
		await expect(persistence.save(stateJson("new"))).rejects.toThrow();
		adapter.failRename = false;
		expect(await persistence.load()).toBe(stateJson("new"));
		expect([...adapter.files.keys()]).toEqual([PATH]);

		// A second crash while writing the next temp file keeps the promoted state.
		adapter.write = async (path) => {
			adapter.files.set(path, "partial");
			throw new Error("crash");
		};
		await expect(persistence.save(stateJson("newer"))).rejects.toThrow();
		expect(await persistence.load()).toBe(stateJson("new"));
	});

	it("does not promote a partial temporary file", async () => {
		const adapter = new MemoryAdapter();
		const persistence = new AdapterStatePersistence(adapter, PATH);
		const partial = stateJson("t").slice(0, 10);
		adapter.files.set(`${PATH}.tmp`, partial);
		expect(await persistence.load()).toBe(partial);
		expect([...adapter.files.keys()]).toEqual([`${PATH}.tmp`]);
		const state = await SyncState.load(persistence, "t");
		expect(state.emptyReason).toBe("corrupt");

		await persistence.save(stateJson("t"));
		expect(await persistence.load()).toBe(stateJson("t"));
		expect([...adapter.files.keys()]).toEqual([PATH]);
	});
});
