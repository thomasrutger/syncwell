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
	const response = await fetch(req.url, {
		method: req.method,
		headers,
		body: req.body,
	});
	const responseHeaders: Record<string, string> = {};
	response.headers.forEach((value, key) => {
		responseHeaders[key] = value;
	});
	return {
		status: response.status,
		headers: responseHeaders,
		text: await response.text(),
	};
};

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
		// Nested folders check that depth=unlimited really recurses.
		// TODO(#18, #23): also create and assert a nested file such as a/b/c.md.
		await conn.resolver.ensureFolder(conn.drivePath("live-nested/a/b"));
		expect(await backend.stat("")).toMatchObject({ path: "", kind: "folder" });
		const paths = (await backend.listAll()).map((e) => e.path);
		expect(paths).toContain("live-nested/a/b");
		expect(await backend.stat("live-nested/a/b")).toMatchObject({
			kind: "folder",
		});
		expect(await backend.stat("syncwell-missing-file.md")).toBeNull();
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
