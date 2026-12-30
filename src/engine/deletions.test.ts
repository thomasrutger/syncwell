/**
 * End-to-end delete propagation between the vault backend and the kDrive
 * backend (over in-memory fakes): deletes go to the trash on both sides,
 * never win over an edit, only remove empty folders, and are never planned
 * from an incomplete listing.
 */

import { describe, expect, it } from "vitest";
import type { HttpRequest } from "../backends/kdrive/client";
import { KDriveConnection } from "../backends/kdrive/connection";
import {
	FAKE_DRIVE_ID,
	FAKE_TOKEN,
	FakeKDrive,
} from "../backends/kdrive/fake-kdrive.test-helpers";
import { KDriveBackend } from "../backends/kdrive/kdrive-backend";
import { FakeAdapter } from "../local/fake-adapter.test-helpers";
import { VaultBackend } from "../local/vault-backend";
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

const config = {
	driveId: FAKE_DRIVE_ID,
	token: FAKE_TOKEN,
	remoteFolder: "/Private/vault",
};
const bytes = (text: string): ArrayBuffer =>
	new TextEncoder().encode(text).buffer as ArrayBuffer;
const text = (data: ArrayBuffer): string => new TextDecoder().decode(data);

/**
 * A vault and a kDrive folder synced with `a.md`, `b.md` and `dir/c.md`.
 * `other` is a second kDrive client, standing in for another device.
 */
async function synced(trashOption = "system") {
	const adapter = new FakeAdapter();
	const local = new VaultBackend(adapter, { trashOption: () => trashOption });
	const drive = new FakeKDrive();
	drive.mkdirs("Private/vault");
	let intercept: ((req: HttpRequest) => boolean) | undefined;
	let truncate: ((req: HttpRequest) => boolean) | undefined;
	const remote = new KDriveBackend(
		new KDriveConnection(config, async (req) => {
			if (intercept?.(req)) return { status: 500, headers: {}, text: "{}" };
			const response = await drive.request(req);
			if (!truncate?.(req) || !/\/files\/\d+\/files\?/.test(req.url)) {
				return response;
			}
			// One item, "more follow", but no cursor to fetch them with.
			const body = JSON.parse(response.text);
			return {
				...response,
				text: JSON.stringify({
					...body,
					data: body.data.slice(0, 1),
					has_more: true,
					cursor: null,
				}),
			};
		}),
	);
	const other = new KDriveBackend(new KDriveConnection(config, drive.request));
	const state = await SyncState.load(new MemoryPersistence(), "target");
	const engine = new SyncEngine({ local, remote, state });
	adapter.file("a.md", "A");
	adapter.file("b.md", "B");
	adapter.folder("dir");
	adapter.file("dir/c.md", "C");
	const first = await engine.sync();
	expect(first.execution?.failed).toEqual([]);
	return {
		adapter,
		local,
		drive,
		remote,
		other,
		state,
		engine,
		/** Fails the remote requests `req` matches with HTTP 500. */
		failRemote(match?: (req: HttpRequest) => boolean) {
			intercept = match;
		},
		/** Truncates the remote listing pages `req` matches, without a cursor. */
		truncateRemote(match?: (req: HttpRequest) => boolean) {
			truncate = match;
		},
	};
}

/** Every file below the vault on `backend`, with its content. */
async function files(
	backend: VaultBackend | KDriveBackend,
): Promise<Record<string, string>> {
	const result: Record<string, string> = {};
	const pending = [""];
	for (
		let folder = pending.pop();
		folder !== undefined;
		folder = pending.pop()
	) {
		for (const entry of await backend.list(folder)) {
			if (entry.kind === "folder") pending.push(entry.path);
			else result[entry.path] = text(await backend.read(entry.path));
		}
	}
	return result;
}

let clock = 2_000_000_000_000;
/** Edits a file in the vault as the user would. */
function editLocal(adapter: FakeAdapter, path: string, content: string) {
	clock += 60_000;
	adapter.file(path, content, clock);
}
/** Edits a remote file from another device. */
async function editRemote(other: KDriveBackend, path: string, content: string) {
	clock += 60_000;
	const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
	if (parent) await other.mkdir(parent);
	await other.write(path, bytes(content), { mtime: clock });
}

describe("delete propagation", () => {
	it("moves local deletes to the kDrive trash", async () => {
		const { adapter, drive, remote, state, engine } = await synced();
		await adapter.trashSystem("a.md");
		await adapter.trashSystem("dir");

		const { execution } = await engine.sync();

		expect(execution?.completed.delete).toBe(3);
		expect(await files(remote)).toEqual({ "b.md": "B" });
		expect(drive.trashed()).toEqual([
			"Private/vault/a.md",
			"Private/vault/dir",
			"Private/vault/dir/c.md",
		]);
		expect(state.get("a.md")).toBeUndefined();
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("moves remote deletes to the system trash", async () => {
		const { adapter, local, other, engine } = await synced("system");
		await other.delete("a.md");
		await other.delete("dir/c.md");
		await other.delete("dir", { onlyIfEmpty: true });

		await engine.sync();

		expect(await files(local)).toEqual({ "b.md": "B" });
		expect([...adapter.systemTrash].sort()).toEqual([
			"a.md",
			"dir",
			"dir/c.md",
		]);
		expect((await engine.sync()).plan).toEqual([]);
	});

	it.each(["local", "none"])(
		"moves remote deletes to the .trash folder (setting %s)",
		async (option) => {
			const { adapter, local, other, engine } = await synced(option);
			await other.delete("a.md");

			await engine.sync();

			expect(await files(local)).toEqual({ "b.md": "B", "dir/c.md": "C" });
			expect(text(await adapter.readBinary(".trash/a.md"))).toBe("A");
			expect(adapter.systemTrash).toEqual([]);
		},
	);
});

describe("delete versus edit", () => {
	it("restores a locally deleted file that was edited remotely", async () => {
		const { adapter, local, drive, other, engine } = await synced();
		await adapter.trashSystem("a.md");
		await editRemote(other, "a.md", "remote edit");

		await engine.sync();

		expect((await files(local))["a.md"]).toBe("remote edit");
		expect(drive.trashed()).toEqual([]);
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("re-uploads a remotely deleted file that was edited locally", async () => {
		const { adapter, remote, other, engine } = await synced();
		await other.delete("a.md");
		editLocal(adapter, "a.md", "local edit");

		await engine.sync();

		expect((await files(remote))["a.md"]).toBe("local edit");
		expect(adapter.systemTrash).toEqual([]);
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("does not trash a remote file edited after listing", async () => {
		const { adapter, local, drive, other, engine } = await synced();
		await adapter.trashSystem("a.md");

		const { execution } = await engine.sync({
			beforeExecute: () =>
				editRemote(other, "a.md", "late edit").then(() => true),
		});

		expect(execution?.failed.map((f) => f.reason)).toEqual(["changed"]);
		expect(drive.trashed()).toEqual([]);
		await engine.sync();
		expect((await files(local))["a.md"]).toBe("late edit");
	});

	it("does not trash a local file edited after listing", async () => {
		const { adapter, remote, other, engine } = await synced();
		await other.delete("a.md");

		const { execution } = await engine.sync({
			beforeExecute: () => {
				editLocal(adapter, "a.md", "late edit");
				return true;
			},
		});

		expect(execution?.failed.map((f) => f.reason)).toEqual(["changed"]);
		expect(adapter.systemTrash).toEqual([]);
		await engine.sync();
		expect((await files(remote))["a.md"]).toBe("late edit");
	});

	it("keeps both versions when a re-created file meets a remote edit", async () => {
		const { adapter, local, other, engine } = await synced();
		await adapter.trashSystem("a.md");
		await engine.sync();
		editLocal(adapter, "a.md", "new local");
		await editRemote(other, "a.md", "new remote");

		const { execution } = await engine.sync();

		expect(execution?.pendingConflicts.map((c) => c.path)).toEqual(["a.md"]);
		expect((await files(local))["a.md"]).toBe("new local");
		expect((await files(other))["a.md"]).toBe("new remote");
	});
});

describe("folder deletes", () => {
	it("keeps a remotely deleted folder that got a new local file", async () => {
		const { adapter, local, remote, other, engine } = await synced();
		await other.delete("dir");
		editLocal(adapter, "dir/new.md", "N");

		await engine.sync();

		expect(adapter.systemTrash).toEqual(["dir/c.md"]);
		expect(await files(local)).toMatchObject({ "dir/new.md": "N" });
		expect(await files(remote)).toMatchObject({ "dir/new.md": "N" });
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("keeps a locally deleted folder that got a new remote file", async () => {
		const { adapter, local, drive, other, engine } = await synced();
		await adapter.trashSystem("dir");
		await editRemote(other, "dir/new.md", "N");

		await engine.sync();

		expect(drive.trashed()).toEqual(["Private/vault/dir/c.md"]);
		expect(await files(local)).toMatchObject({ "dir/new.md": "N" });
		expect((await engine.sync()).plan).toEqual([]);
	});

	it("skips a folder delete when a child appears after listing", async () => {
		const { adapter, drive, other, engine } = await synced();
		await adapter.trashSystem("dir");

		const { execution } = await engine.sync({
			beforeExecute: () =>
				editRemote(other, "dir/late.md", "L").then(() => true),
		});

		expect(execution?.skipped.map((s) => s.reason)).toEqual(["not-empty"]);
		expect(drive.trashed()).toEqual(["Private/vault/dir/c.md"]);
		expect((await files(other))["dir/late.md"]).toBe("L");
	});
});

describe("incomplete listings", () => {
	it("deletes nothing when a remote folder cannot be listed", async () => {
		const ctx = await synced();
		const { adapter, local, remote, drive, state, engine } = ctx;
		const dirId = (await remote.stat("dir"))?.id;
		await adapter.trashSystem("a.md");
		// Forces the folder-by-folder walk, then fails one subfolder.
		ctx.failRemote(
			(req) =>
				req.url.includes("depth=unlimited") ||
				req.url.includes(`/files/${dirId}/files`),
		);

		await expect(engine.sync()).rejects.toThrow();

		expect(drive.trashed()).toEqual([]);
		expect(adapter.systemTrash).toEqual(["a.md"]);
		expect(await files(local)).toEqual({ "b.md": "B", "dir/c.md": "C" });
		expect(state.get("dir/c.md")).toBeDefined();

		ctx.failRemote(undefined);
		await engine.sync();
		expect(drive.trashed()).toEqual(["Private/vault/a.md"]);
		expect(await files(local)).toEqual({ "b.md": "B", "dir/c.md": "C" });
	});

	it("deletes nothing when a local folder cannot be listed", async () => {
		const { adapter, drive, other, engine } = await synced();
		await other.delete("a.md");
		const list = adapter.list.bind(adapter);
		adapter.list = async (path) => {
			if (path === "dir") throw new Error("EIO");
			return list(path);
		};

		await expect(engine.sync()).rejects.toThrow();

		expect(adapter.systemTrash).toEqual([]);
		expect(drive.trashed()).toEqual(["Private/vault/a.md"]);
		expect(await files(other)).toEqual({ "b.md": "B", "dir/c.md": "C" });
	});

	it("falls back to the folder walk when a full listing is truncated", async () => {
		const ctx = await synced();
		ctx.truncateRemote((req) => req.url.includes("depth=unlimited"));

		const { plan } = await ctx.engine.sync();

		expect(plan).toEqual([]);
		expect(ctx.adapter.systemTrash).toEqual([]);
		expect(ctx.drive.trashed()).toEqual([]);
	});

	it("deletes nothing when every remote listing is truncated", async () => {
		const ctx = await synced();
		const { adapter, local, drive, engine } = ctx;
		ctx.truncateRemote(() => true);

		await expect(engine.sync()).rejects.toThrow(/page cursor/);

		expect(adapter.systemTrash).toEqual([]);
		expect(drive.trashed()).toEqual([]);
		expect(await files(local)).toEqual({
			"a.md": "A",
			"b.md": "B",
			"dir/c.md": "C",
		});
	});
});
