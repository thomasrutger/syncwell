/// <reference types="node" />
import { describe, expect, it } from "vitest";
import type { RequestFn } from "./client";
import { KDriveConnection } from "./connection";
import { KDriveBackend } from "./kdrive-backend";

const token = process.env.SYNCWELL_KDRIVE_TOKEN;
const driveId = process.env.SYNCWELL_KDRIVE_DRIVE_ID;
const folder = process.env.SYNCWELL_KDRIVE_TEST_FOLDER;

// Test-only stand-in for Obsidian's requestUrl; the plugin never uses fetch.
const nodeRequest: RequestFn = async (req) => {
	const headers = { ...req.headers };
	if (req.contentType) {
		headers["Content-Type"] = req.contentType;
	}
	// Redirects are left to the client, as with requestUrl on some platforms.
	const response = await fetch(req.url, {
		method: req.method,
		headers,
		body: req.body,
		redirect: "manual",
	});
	const responseHeaders: Record<string, string> = {};
	response.headers.forEach((value, key) => {
		responseHeaders[key] = value;
	});
	const body = await response.arrayBuffer();
	return {
		status: response.status,
		headers: responseHeaders,
		text: new TextDecoder().decode(body),
		arrayBuffer: body,
	};
};

const bytes = (text: string) =>
	new TextEncoder().encode(text).buffer as ArrayBuffer;
const text = (data: ArrayBuffer) => new TextDecoder().decode(data);

describe.skipIf(!token || !driveId || !folder)("kDrive (live)", () => {
	const config = {
		token: token ?? "",
		driveId: driveId ?? "",
		remoteFolder: folder ?? "",
	};

	it("connects and resolves the test folder", async () => {
		const conn = new KDriveConnection(config, nodeRequest);
		await conn.checkConnection({ createFolder: true });
		const root = await conn.resolve("");
		expect(root?.kind).toBe("folder");
	});

	it("lists and stats the test folder", async () => {
		const conn = new KDriveConnection(config, nodeRequest);
		const backend = new KDriveBackend(conn);
		await conn.checkConnection({ createFolder: true });
		// A nested file checks that depth=unlimited really recurses.
		await backend.mkdir("live-nested/a/b");
		const nested = await backend.write("live-nested/a/b/c.md", bytes("c"), {
			mtime: Date.now(),
		});
		expect(await backend.stat("")).toMatchObject({ path: "", kind: "folder" });
		const entries = await backend.listAll();
		expect(entries.map((e) => e.path)).toContain("live-nested/a/b");
		expect(
			entries.find((e) => e.path === "live-nested/a/b/c.md"),
		).toMatchObject({ kind: "file", size: 1, mtime: nested.mtime });
		expect(await backend.stat("live-nested/a/b")).toMatchObject({
			kind: "folder",
		});
		expect(await backend.stat("syncwell-missing-file.md")).toBeNull();
		await backend.delete("live-nested");
	});

	it("writes, reads, renames and deletes", { timeout: 60_000 }, async () => {
		const conn = new KDriveConnection(config, nodeRequest);
		const backend = new KDriveBackend(conn);
		await conn.checkConnection({ createFolder: true });
		const dir = `live-roundtrip-${Date.now()}`;
		const mtime = Date.UTC(2024, 0, 2, 3, 4, 5, 678);
		try {
			await backend.mkdir(`${dir}/sub`);
			expect(await backend.mkdir(`${dir}/sub`)).toMatchObject({
				kind: "folder",
			});
			const created = await backend.write(`${dir}/a.md`, bytes("one"), {
				mtime,
				expected: null,
			});
			expect(created).toMatchObject({ size: 3, mtime: mtime - 678 });
			await expect(
				backend.write(`${dir}/a.md`, bytes("x"), { mtime, expected: null }),
			).rejects.toMatchObject({ code: "conflict" });
			expect(text(await backend.read(`${dir}/a.md`))).toBe("one");

			const updated = await backend.write(`${dir}/a.md`, bytes("three"), {
				mtime: mtime + 5000,
				expected: created,
			});
			expect(updated.size).toBe(5);
			expect(await backend.stat(`${dir}/a.md`)).toMatchObject({
				size: 5,
				mtime: updated.mtime,
			});
			expect(text(await backend.read(`${dir}/a.md`))).toBe("three");

			await backend.rename(`${dir}/a.md`, `${dir}/sub/b.md`, {
				expected: updated,
			});
			await backend.rename(`${dir}/sub/b.md`, `${dir}/sub/B.md`);
			expect(await backend.stat(`${dir}/a.md`)).toBeNull();
			expect(text(await backend.read(`${dir}/sub/B.md`))).toBe("three");
			await backend.rename(`${dir}/sub`, `${dir}/moved`);
			expect((await backend.list(`${dir}/moved`)).map((e) => e.path)).toEqual([
				`${dir}/moved/B.md`,
			]);

			await backend.delete(`${dir}/moved/B.md`);
			expect(await backend.stat(`${dir}/moved/B.md`)).toBeNull();
			await expect(
				backend.delete(`${dir}/moved/B.md`),
			).resolves.toBeUndefined();
		} finally {
			await backend.delete(dir);
		}
		expect(await backend.stat(dir)).toBeNull();
	});

	it("reports changes from the activity log", { timeout: 90_000 }, async () => {
		const conn = new KDriveConnection(config, nodeRequest);
		const backend = new KDriveBackend(conn);
		await conn.checkConnection({ createFolder: true });
		const begin = await backend.changesSince(null);
		expect(begin.type).toBe("changes");
		if (begin.type !== "changes") return;
		const dir = `live-changes-${Date.now()}`;
		try {
			await backend.mkdir(dir);
			await backend.write(`${dir}/a.md`, bytes("a"), { mtime: Date.now() });
			await backend.rename(`${dir}/a.md`, `${dir}/b.md`);
			// The activity log may lag behind; poll for a while.
			let paths: string[] = [];
			for (let i = 0; i < 10 && !paths.includes(`${dir}/b.md`); i++) {
				await new Promise((resolve) => setTimeout(resolve, 3000));
				const result = await backend.changesSince(begin.cursor);
				expect(result.type).toBe("changes");
				if (result.type !== "changes") return;
				paths = result.changes.map((c) =>
					c.type === "deleted" ? c.path : c.entry.path,
				);
			}
			expect(paths).toContain(`${dir}/b.md`);
		} finally {
			await backend.delete(dir);
		}
	});

	it("rejects an invalid token", async () => {
		const conn = new KDriveConnection(
			{ ...config, token: "invalid" },
			nodeRequest,
		);
		await expect(conn.checkConnection()).rejects.toMatchObject({
			code: "auth",
		});
	});
});
