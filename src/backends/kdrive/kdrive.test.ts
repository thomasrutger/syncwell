import { describe, expect, it } from "vitest";
import {
	AuthError,
	ConflictError,
	InvalidPathError,
	NetworkError,
	NotFoundError,
	OtherBackendError,
	RateLimitError,
} from "../backend";
import type { HttpRequest, HttpResponse } from "./client";
import { KDriveClient, parseRetryAfter } from "./client";
import { KDriveConnection } from "./connection";

type Handler = (req: HttpRequest) => HttpResponse | Promise<HttpResponse>;

const json = (status: number, body: unknown, headers = {}): HttpResponse => ({
	status,
	headers,
	text: JSON.stringify(body),
});
const ok = (data: unknown, extra = {}) =>
	json(200, { result: "success", data, ...extra });

/** Fake kDrive serving a directory tree keyed by parent id. */
function fakeDrive(
	tree: Record<number, { id: number; name: string; type: string }[]>,
	createHook?: (parent: number, name: string) => HttpResponse | undefined,
) {
	const requests: HttpRequest[] = [];
	let nextId = 100;
	const handler: Handler = (req) => {
		const url = new URL(req.url);
		let m = url.pathname.match(/^\/3\/drive\/42\/files\/(\d+)\/files$/);
		if (m) {
			const children = tree[Number(m[1])] ?? [];
			const start = Number(url.searchParams.get("cursor") ?? 0);
			// Two items per page to exercise pagination.
			const page = children.slice(start, start + 2);
			const more = start + 2 < children.length;
			return ok(page, {
				has_more: more,
				cursor: more ? String(start + 2) : null,
			});
		}
		m = url.pathname.match(/^\/3\/drive\/42\/files\/(\d+)\/directory$/);
		if (m && req.method === "POST") {
			const parent = Number(m[1]);
			const name: string = JSON.parse(String(req.body)).name;
			const hooked = createHook?.(parent, name);
			if (hooked) {
				return hooked;
			}
			const dir = { id: nextId++, name, type: "dir" };
			tree[parent] = [...(tree[parent] ?? []), dir];
			return ok(dir);
		}
		if (url.pathname === "/2/drive/42") {
			return ok({ id: 42, name: "My kDrive" });
		}
		return json(404, { result: "error", error: { code: "not_found" } });
	};
	const request = async (req: HttpRequest) => {
		requests.push(req);
		return handler(req);
	};
	return { requests, request, tree };
}

const config = {
	driveId: "42",
	token: "secret",
	remoteFolder: "/Private/notes/",
};

type Tree = Record<number, { id: number; name: string; type: string }[]>;

const sampleTree = (): Tree => ({
	1: [
		{ id: 3, name: "Common documents", type: "dir" },
		{ id: 4, name: "Shared", type: "dir" },
		{ id: 5, name: "Private", type: "dir" },
	],
	5: [
		{ id: 10, name: "a.txt", type: "file" },
		{ id: 11, name: "notes", type: "dir" },
	],
	11: [{ id: 20, name: "Note.md", type: "file" }],
});

/** Resolves to the rejection reason of a promise that must reject. */
const failure = (promise: Promise<unknown>) =>
	promise.then(
		() => {
			throw new Error("expected the promise to reject");
		},
		(e: unknown) => e as RateLimitError,
	);

describe("KDriveClient", () => {
	const clientFor = (handler: Handler) =>
		new KDriveClient("42", "secret", async (req) => handler(req));

	it("adds the bearer token and unwraps data", async () => {
		let seen: HttpRequest | undefined;
		const client = clientFor((req) => {
			seen = req;
			return ok({ id: 42 });
		});
		await expect(client.call("GET", "/2/drive/42")).resolves.toEqual({
			id: 42,
		});
		expect(seen?.url).toBe("https://api.infomaniak.com/2/drive/42");
		expect(seen?.headers.Authorization).toBe("Bearer secret");
	});

	it.each([
		[401, AuthError, /invalid or has expired/],
		[403, AuthError, /denied access \(x\).*kDrive scope.*permission/],
		[404, NotFoundError, /Not found/],
		[409, ConflictError, /Conflict/],
		[500, NetworkError, /server error/],
		[502, NetworkError, /server error/],
		[503, NetworkError, /server error/],
		[400, OtherBackendError, /failed/],
	])("maps HTTP %i to the right error", async (status, type, message) => {
		const client = clientFor(() =>
			json(status, { result: "error", error: { code: "x", description: "y" } }),
		);
		const error = await failure(client.call("GET", "/x"));
		expect(error).toBeInstanceOf(type);
		expect(error.message).toMatch(message);
		expect(error.message).not.toContain("secret");
	});

	it("maps 429 to a rate limit error with retry-after", async () => {
		const client = new KDriveClient(
			"42",
			"secret",
			async () => json(429, { result: "error" }, { "Retry-After": "7" }),
			{ maxRetries: 0 },
		);
		const error = await failure(client.call("GET", "/x"));
		expect(error).toBeInstanceOf(RateLimitError);
		expect(error.retryAfterMs).toBe(7000);
	});

	it("maps a rejected request to a network error", async () => {
		const client = clientFor(() => {
			throw new Error("offline");
		});
		await expect(client.call("GET", "/x")).rejects.toBeInstanceOf(NetworkError);
	});

	it("treats an error envelope with status 200 as a failure", async () => {
		const client = clientFor(() => json(200, { result: "error" }));
		await expect(client.call("GET", "/x")).rejects.toBeInstanceOf(
			OtherBackendError,
		);
	});

	it("rejects non-JSON success responses", async () => {
		const client = clientFor(() => ({
			status: 200,
			headers: {},
			text: "<html>",
		}));
		await expect(client.call("GET", "/x")).rejects.toBeInstanceOf(
			OtherBackendError,
		);
	});

	it("follows pagination cursors", async () => {
		const drive = fakeDrive(sampleTree());
		const client = new KDriveClient("42", "secret", drive.request);
		const children = await client.listChildren(1);
		expect(children.map((c) => c.id)).toEqual([3, 4, 5]);
		expect(drive.requests).toHaveLength(2);
		expect(drive.requests[1]?.url).toContain("cursor=2");
	});

	it("parses retry-after dates", () => {
		expect(parseRetryAfter("Thu, 01 Jan 1970 00:00:10 GMT", 4000)).toBe(6000);
		expect(parseRetryAfter(undefined)).toBeUndefined();
	});
});

describe("KDriveConnection", () => {
	it("validates the config", () => {
		const request = fakeDrive({}).request;
		expect(
			() => new KDriveConnection({ ...config, driveId: "abc" }, request),
		).toThrow(InvalidPathError);
		expect(
			() => new KDriveConnection({ ...config, token: " " }, request),
		).toThrow(InvalidPathError);
	});

	it("resolves paths below the remote folder and caches them", async () => {
		const drive = fakeDrive(sampleTree());
		const conn = new KDriveConnection(config, drive.request);
		expect(await conn.resolve("")).toEqual({ id: 11, kind: "folder" });
		expect(await conn.resolve("Note.md")).toEqual({ id: 20, kind: "file" });
		const count = drive.requests.length;
		expect(await conn.resolve("Note.md")).toEqual({ id: 20, kind: "file" });
		expect(await conn.resolver.resolve("Private/a.txt")).toEqual({
			id: 10,
			kind: "file",
		});
		expect(drive.requests).toHaveLength(count);
		expect(await conn.resolve("missing.md")).toBeNull();
		expect(await conn.resolve("Note.md/child")).toBeNull();
	});

	it("re-lists after invalidation", async () => {
		const drive = fakeDrive(sampleTree());
		const conn = new KDriveConnection(config, drive.request);
		await conn.resolve("Note.md");
		drive.tree[11] = [{ id: 21, name: "Note.md", type: "file" }];
		conn.resolver.invalidate("Private/notes/Note.md");
		expect(await conn.resolve("Note.md")).toEqual({ id: 21, kind: "file" });
	});

	it("checks token, drive and folder", async () => {
		const drive = fakeDrive(sampleTree());
		await expect(
			new KDriveConnection(config, drive.request).checkConnection(),
		).resolves.toBeUndefined();
		expect(drive.requests[0]?.url).toBe(
			"https://api.infomaniak.com/2/drive/42",
		);
	});

	it("reports a missing drive", async () => {
		const drive = fakeDrive(sampleTree());
		const conn = new KDriveConnection(
			{ ...config, driveId: "7" },
			drive.request,
		);
		await expect(conn.checkConnection()).rejects.toThrow(
			/kDrive 7 was not found/,
		);
	});

	it("reports an invalid token", async () => {
		const conn = new KDriveConnection(config, async () =>
			json(401, { result: "error" }),
		);
		await expect(conn.checkConnection()).rejects.toBeInstanceOf(AuthError);
	});

	it("reports a missing folder or one that is a file", async () => {
		const drive = fakeDrive(sampleTree());
		const missing = new KDriveConnection(
			{ ...config, remoteFolder: "/Private/x" },
			drive.request,
		);
		await expect(missing.checkConnection()).rejects.toThrow(
			/"\/Private\/x" does not exist/,
		);
		const file = new KDriveConnection(
			{ ...config, remoteFolder: "/Private/a.txt" },
			drive.request,
		);
		await expect(file.checkConnection()).rejects.toBeInstanceOf(ConflictError);
	});

	it("creates the folder and missing parents when asked", async () => {
		const drive = fakeDrive(sampleTree());
		const conn = new KDriveConnection(
			{ ...config, remoteFolder: "Private/new/vault" },
			drive.request,
		);
		await conn.checkConnection({ createFolder: true });
		const posts = drive.requests.filter((r) => r.method === "POST");
		expect(posts.map((r) => [r.url, r.body])).toEqual([
			[
				"https://api.infomaniak.com/3/drive/42/files/5/directory",
				'{"name":"new"}',
			],
			[
				"https://api.infomaniak.com/3/drive/42/files/100/directory",
				'{"name":"vault"}',
			],
		]);
		expect(await conn.resolve("")).toEqual({ id: 101, kind: "folder" });
	});

	it("rejects vault paths that escape the remote folder", async () => {
		const conn = new KDriveConnection(config, fakeDrive(sampleTree()).request);
		expect(() => conn.drivePath("../a.txt")).toThrow(InvalidPathError);
		await expect(conn.resolve("x/../../a.txt")).rejects.toBeInstanceOf(
			InvalidPathError,
		);
		expect(conn.drivePath("/sub//Note.md")).toBe("Private/notes/sub/Note.md");
	});

	it("drops stale children and their subtrees when a folder is re-listed", async () => {
		const drive = fakeDrive({
			...sampleTree(),
			11: [
				{ id: 20, name: "Note.md", type: "file" },
				{ id: 30, name: "sub", type: "dir" },
			],
			30: [{ id: 31, name: "deep.md", type: "file" }],
		});
		const conn = new KDriveConnection(config, drive.request);
		expect(await conn.resolve("sub/deep.md")).toEqual({ id: 31, kind: "file" });
		drive.tree[11] = [{ id: 40, name: "sub", type: "dir" }];
		expect(await conn.resolve("other.md")).toBeNull();
		expect(await conn.resolve("Note.md")).toBeNull();
		drive.tree[40] = [];
		expect(await conn.resolve("sub")).toEqual({ id: 40, kind: "folder" });
		expect(await conn.resolve("sub/deep.md")).toBeNull();
	});

	it("rejects names that collide after NFC normalisation", async () => {
		const drive = fakeDrive({
			...sampleTree(),
			11: [
				{ id: 20, name: "caf\u00e9.md", type: "file" },
				{ id: 21, name: "cafe\u0301.md", type: "file" },
				{ id: 22, name: "ok.md", type: "file" },
			],
		});
		const conn = new KDriveConnection(config, drive.request);
		await expect(conn.resolve("caf\u00e9.md")).rejects.toBeInstanceOf(
			ConflictError,
		);
		expect(await conn.resolve("ok.md")).toEqual({ id: 22, kind: "file" });
	});

	it("recovers when a folder was created concurrently", async () => {
		const tree = sampleTree();
		const drive = fakeDrive(tree, (parent, name) => {
			tree[parent] = [...(tree[parent] ?? []), { id: 77, name, type: "dir" }];
			return json(409, { result: "error", error: { code: "conflict" } });
		});
		const conn = new KDriveConnection(
			{ ...config, remoteFolder: "Private/new" },
			drive.request,
		);
		await conn.checkConnection({ createFolder: true });
		expect(await conn.resolve("")).toEqual({ id: 77, kind: "folder" });
	});

	it("names a case-variant clash when folder creation conflicts", async () => {
		const tree = sampleTree();
		const drive = fakeDrive(tree, () =>
			json(409, { result: "error", error: { code: "conflict" } }),
		);
		const conn = new KDriveConnection(
			{ ...config, remoteFolder: "Private/Notes" },
			drive.request,
		);
		await expect(conn.checkConnection({ createFolder: true })).rejects.toThrow(
			/"notes" already exists and differs only in case/,
		);
	});
});
