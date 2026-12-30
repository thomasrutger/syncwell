import { describe, expect, it } from "vitest";
import {
	ConflictError,
	listTree,
	NotFoundError,
	RateLimitError,
} from "../backend";
import type { HttpRequest, HttpResponse, KDriveFile } from "./client";
import { KDriveClient } from "./client";
import { KDriveConnection } from "./connection";
import { KDriveBackend, toEntry } from "./kdrive-backend";

const json = (status: number, body: unknown, headers = {}): HttpResponse => ({
	status,
	headers,
	text: JSON.stringify(body),
});
const ok = (data: unknown, extra = {}) =>
	json(200, { result: "success", data, ...extra });
const notFound = () => json(404, { result: "error", error: { code: "x" } });

type Tree = Record<number, KDriveFile[]>;

const file = (id: number, name: string, extra = {}): KDriveFile => ({
	id,
	name,
	type: "file",
	size: id * 10,
	last_modified_at: 1_700_000_000 + id,
	hash: `xxh3:${id}`,
	etag: `etag-${id}`,
	...extra,
});
const dir = (id: number, name: string): KDriveFile => ({
	id,
	name,
	type: "dir",
	last_modified_at: 1_700_000_000,
});

/** Drive root 1 → Private (5) → notes (11) = the vault. */
const sampleTree = (): Tree => ({
	1: [dir(5, "Private")],
	5: [dir(11, "notes")],
	11: [file(20, "Note.md"), dir(21, "sub"), file(22, "b.md")],
	21: [dir(30, "deep"), file(31, "c.md")],
	30: [file(40, "d.md")],
});

function fakeDrive(tree: Tree) {
	const requests: HttpRequest[] = [];
	const request = async (req: HttpRequest) => {
		requests.push(req);
		const url = new URL(req.url);
		let m = url.pathname.match(/^\/3\/drive\/42\/files\/(\d+)\/files$/);
		if (m) {
			const children = tree[Number(m[1])];
			if (children === undefined) {
				return notFound();
			}
			const start = Number(url.searchParams.get("cursor") ?? 0);
			const page = children.slice(start, start + 2);
			const more = start + 2 < children.length;
			return ok(page, {
				has_more: more,
				cursor: more ? String(start + 2) : null,
			});
		}
		m = url.pathname.match(/^\/3\/drive\/42\/files\/(\d+)$/);
		if (m) {
			const id = Number(m[1]);
			const found =
				id === 1
					? dir(1, "")
					: Object.values(tree)
							.flat()
							.find((f) => f.id === id);
			return found ? ok(found) : notFound();
		}
		return notFound();
	};
	return { requests, request, tree };
}

const config = {
	driveId: "42",
	token: "secret",
	remoteFolder: "/Private/notes",
};

function setup(tree = sampleTree(), remoteFolder = config.remoteFolder) {
	const drive = fakeDrive(tree);
	const backend = new KDriveBackend(
		new KDriveConnection({ ...config, remoteFolder }, drive.request),
	);
	return { drive, backend };
}

describe("toEntry", () => {
	it("maps file metadata", () => {
		expect(toEntry("a/Note.md", file(20, "Note.md"))).toEqual({
			path: "a/Note.md",
			kind: "file",
			size: 200,
			mtime: 1_700_000_020_000,
			id: "20",
			revision: "xxh3:20",
			hash: "xxh3:20",
		});
	});

	it("falls back to the etag as revision and omits folder sizes", () => {
		expect(toEntry("x", file(3, "x", { hash: undefined })).revision).toBe(
			"etag-3",
		);
		expect(toEntry("d", { ...dir(4, "d"), size: 99 })).toEqual({
			path: "d",
			kind: "folder",
			size: 0,
			mtime: 1_700_000_000_000,
			id: "4",
		});
	});
});

describe("KDriveBackend", () => {
	it("reports second precision", () => {
		expect(setup().backend.mtimePrecisionMs).toBe(1000);
	});

	it("lists direct children across pages and requests hash and etag", async () => {
		const { backend, drive } = setup();
		const entries = await backend.list("");
		expect(entries.map((e) => [e.path, e.kind])).toEqual([
			["Note.md", "file"],
			["sub", "folder"],
			["b.md", "file"],
		]);
		const listing = drive.requests.filter((r) => r.url.includes("/11/files"));
		expect(listing).toHaveLength(2);
		expect(new URL(listing[0]?.url ?? "").searchParams.get("with")).toBe(
			"hash,etag",
		);
		expect((await backend.list("sub/deep")).map((e) => e.path)).toEqual([
			"sub/deep/d.md",
		]);
	});

	it("rejects listing a missing folder or a file", async () => {
		const { backend } = setup();
		await expect(backend.list("nope")).rejects.toBeInstanceOf(NotFoundError);
		await expect(backend.list("Note.md")).rejects.toBeInstanceOf(NotFoundError);
	});

	it("lists the whole tree recursively", async () => {
		const { backend } = setup();
		const entries = await listTree(backend);
		expect(entries.map((e) => e.path).sort()).toEqual([
			"Note.md",
			"b.md",
			"sub",
			"sub/c.md",
			"sub/deep",
			"sub/deep/d.md",
		]);
		expect(entries.find((e) => e.path === "sub/deep/d.md")).toMatchObject({
			id: "40",
			size: 400,
		});
	});

	it("reuses the path cache filled by listAll", async () => {
		const { backend, drive } = setup();
		await backend.listAll();
		const before = drive.requests.length;
		await backend.list("sub/deep");
		expect(
			drive.requests.slice(before).map((r) => new URL(r.url).pathname),
		).toEqual(["/3/drive/42/files/30/files"]);
	});

	it("stats files, folders and the root", async () => {
		const { backend } = setup();
		expect(await backend.stat("sub/c.md")).toMatchObject({
			path: "sub/c.md",
			kind: "file",
			size: 310,
			revision: "xxh3:31",
		});
		expect(await backend.stat("sub")).toMatchObject({
			kind: "folder",
			id: "21",
		});
		expect(await backend.stat("")).toMatchObject({
			path: "",
			kind: "folder",
			id: "11",
		});
	});

	it("stats the drive root when the remote folder is the root", async () => {
		const { backend } = setup(sampleTree(), "/");
		expect(await backend.stat("")).toMatchObject({ path: "", id: "1" });
		expect((await backend.list("")).map((e) => e.path)).toEqual(["Private"]);
	});

	it("returns null for missing paths", async () => {
		const { backend } = setup();
		expect(await backend.stat("missing.md")).toBeNull();
		expect(await backend.stat("missing/x.md")).toBeNull();
		expect(await backend.stat("Note.md/x")).toBeNull();
	});

	it("sees remote changes and ignores trashed items", async () => {
		const { backend, drive } = setup();
		expect(await backend.stat("b.md")).not.toBeNull();
		drive.tree[11] = [
			file(20, "Note.md", { size: 5, hash: "xxh3:new" }),
			file(22, "b.md", { status: "trashed" }),
		];
		expect(await backend.stat("b.md")).toBeNull();
		expect(await backend.stat("Note.md")).toMatchObject({
			size: 5,
			revision: "xxh3:new",
		});
	});

	it("re-resolves a folder whose cached id went stale", async () => {
		const { backend, drive } = setup();
		await backend.list("sub");
		// "sub" was replaced remotely by a new folder with another id.
		delete drive.tree[21];
		drive.tree[11] = [dir(50, "sub")];
		drive.tree[50] = [file(51, "new.md")];
		expect((await backend.list("sub")).map((e) => e.id)).toEqual(["51"]);
		expect(await backend.stat("sub/c.md")).toBeNull();
	});

	it("rejects names that collide after NFC normalisation", async () => {
		const tree = sampleTree();
		tree[11] = [file(60, "caf\u00e9.md"), file(61, "cafe\u0301.md")];
		const { backend } = setup(tree);
		await expect(backend.list("")).rejects.toBeInstanceOf(ConflictError);
		await expect(backend.stat("caf\u00e9.md")).rejects.toBeInstanceOf(
			ConflictError,
		);
	});

	it("does not implement writes yet", async () => {
		await expect(setup().backend.read("Note.md")).rejects.toThrow(
			/not implemented/,
		);
	});
});

describe("KDriveClient rate limiting", () => {
	const limited = (headers: Record<string, string> = {}) =>
		json(429, { result: "error" }, headers);

	it("retries after Retry-After, then succeeds", async () => {
		const waits: number[] = [];
		let calls = 0;
		const client = new KDriveClient(
			"42",
			"secret",
			async () => (++calls < 3 ? limited({ "Retry-After": "2" }) : ok("done")),
			{ sleep: async (ms) => void waits.push(ms) },
		);
		await expect(client.call("GET", "/x")).resolves.toBe("done");
		expect(waits).toEqual([2000, 2000]);
	});

	it("backs off exponentially without Retry-After and gives up", async () => {
		const waits: number[] = [];
		let calls = 0;
		const client = new KDriveClient(
			"42",
			"secret",
			async () => {
				calls++;
				return limited();
			},
			{ maxRetries: 3, sleep: async (ms) => void waits.push(ms) },
		);
		await expect(client.call("GET", "/x")).rejects.toBeInstanceOf(
			RateLimitError,
		);
		expect(waits).toEqual([1000, 2000, 4000]);
		expect(calls).toBe(4);
	});

	it("fails at once when Retry-After exceeds the maximum delay", async () => {
		const waits: number[] = [];
		const client = new KDriveClient(
			"42",
			"secret",
			async () => limited({ "retry-after": "3600" }),
			{ sleep: async (ms) => void waits.push(ms) },
		);
		const error = await client.call("GET", "/x").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(RateLimitError);
		expect((error as RateLimitError).retryAfterMs).toBe(3_600_000);
		expect(waits).toEqual([]);
	});
});
