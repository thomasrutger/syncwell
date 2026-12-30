import { describe, expect, it } from "vitest";
import {
	ConflictError,
	InvalidPathError,
	listTree,
	NotFoundError,
	OtherBackendError,
	RateLimitError,
} from "../backend";
import { runBackendContractTests } from "../contract.test-helpers";
import type { HttpRequest, HttpResponse, KDriveFile } from "./client";
import { KDRIVE_MAX_UPLOAD_BYTES, KDriveClient } from "./client";
import { KDriveConnection } from "./connection";
import {
	FAKE_DRIVE_ID,
	FAKE_TOKEN,
	FakeKDrive,
	type FakeKDriveOptions,
} from "./fake-kdrive.test-helpers";
import { KDriveBackend, KDriveBusyError, toEntry } from "./kdrive-backend";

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

interface FakeOptions {
	/** Reject depth=unlimited with HTTP 400. */
	noDepth?: boolean;
	/** Omit `parent_id` of these ids in depth=unlimited listings. */
	orphans?: number[];
	/** Called before serving a listing of `dirId`; may mutate the tree. */
	beforeList?: (dirId: number) => void;
}

function fakeDrive(tree: Tree, options: FakeOptions = {}) {
	const requests: HttpRequest[] = [];
	const withParents = (parent: number) =>
		(tree[parent] ?? []).map((f) => ({ ...f, parent_id: parent }));
	const descendants = (parent: number): KDriveFile[] =>
		withParents(parent).flatMap((f) =>
			f.type === "dir" ? [f, ...descendants(f.id)] : [f],
		);
	const page = (items: KDriveFile[], url: URL) => {
		const start = Number(url.searchParams.get("cursor") ?? 0);
		const more = start + 2 < items.length;
		return ok(items.slice(start, start + 2), {
			has_more: more,
			cursor: more ? String(start + 2) : null,
		});
	};
	const request = async (req: HttpRequest) => {
		requests.push(req);
		const url = new URL(req.url);
		let m = url.pathname.match(/^\/3\/drive\/42\/files\/(\d+)\/files$/);
		if (m) {
			const id = Number(m[1]);
			options.beforeList?.(id);
			if (tree[id] === undefined) {
				return notFound();
			}
			if (url.searchParams.get("depth") === "unlimited") {
				return options.noDepth || id === 1
					? json(400, { result: "error", error: { code: "validation_failed" } })
					: page(
							descendants(id).map((f) =>
								options.orphans?.includes(f.id)
									? { ...f, parent_id: undefined }
									: f,
							),
							url,
						);
			}
			return page(withParents(id), url);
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

function setup(
	tree = sampleTree(),
	remoteFolder = config.remoteFolder,
	options: FakeOptions = {},
) {
	const drive = fakeDrive(tree, options);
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

	it("omits the revision without a hash and folder sizes", () => {
		const entry = toEntry("x", file(3, "x", { hash: null }));
		expect(entry.revision).toBeUndefined();
		expect(entry.hash).toBeUndefined();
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

	it("lists direct children across pages and requests the hash", async () => {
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

	const allPaths = [
		"Note.md",
		"b.md",
		"sub",
		"sub/c.md",
		"sub/deep",
		"sub/deep/d.md",
	];

	it("lists the whole tree in one paginated depth=unlimited listing", async () => {
		const { backend, drive } = setup();
		await backend.stat("");
		const before = drive.requests.length;
		const entries = await listTree(backend);
		const urls = drive.requests.slice(before).map((r) => new URL(r.url));
		expect(urls.map((u) => u.pathname)).toEqual(
			Array(3).fill("/3/drive/42/files/11/files"),
		);
		expect(urls[0]?.searchParams.get("depth")).toBe("unlimited");
		expect(entries.map((e) => e.path).sort()).toEqual(allPaths);
		expect(entries.find((e) => e.path === "sub/deep/d.md")).toMatchObject({
			id: "40",
			size: 400,
		});
	});

	it("walks folder by folder when the server rejects depth", async () => {
		const { backend } = setup(sampleTree(), config.remoteFolder, {
			noDepth: true,
		});
		expect((await backend.listAll()).map((e) => e.path).sort()).toEqual(
			allPaths,
		);
	});

	it("walks from the drive root without depth", async () => {
		const { backend, drive } = setup(sampleTree(), "/");
		const entries = await backend.listAll();
		expect(entries.map((e) => e.path)).toContain("Private/notes/sub/deep/d.md");
		expect(drive.requests.some((r) => r.url.includes("depth"))).toBe(false);
	});

	it("skips a subfolder deleted during the walk", async () => {
		const tree = sampleTree();
		const { backend } = setup(tree, config.remoteFolder, {
			noDepth: true,
			beforeList: (id) => {
				if (id === 21) {
					delete tree[21];
				}
			},
		});
		expect((await backend.listAll()).map((e) => e.path).sort()).toEqual([
			"Note.md",
			"b.md",
			"sub",
		]);
	});

	it.each([{ noDepth: false }, { noDepth: true }])(
		"ignores trashed items (%o)",
		async (options) => {
			const tree = sampleTree();
			tree[11]?.push(file(70, "gone.md", { status: "trashed" }));
			tree[21]?.push(file(71, "gone2.md", { status: "trash_inherited" }));
			const { backend } = setup(tree, config.remoteFolder, options);
			expect((await backend.listAll()).map((e) => e.path).sort()).toEqual(
				allPaths,
			);
			expect(await backend.stat("gone.md")).toBeNull();
		},
	);

	it.each([
		{ noDepth: false, status: "uploading" },
		{ noDepth: true, status: "uploading" },
		{ noDepth: false, status: "something_new" },
		{ noDepth: true, status: "something_new" },
	])(
		"rejects as retryable when an item is busy (%o)",
		async ({ noDepth, status }) => {
			const tree = sampleTree();
			tree[30]?.push(file(70, "partial.md", { status }));
			const { backend } = setup(tree, config.remoteFolder, { noDepth });
			await expect(backend.listAll()).rejects.toBeInstanceOf(KDriveBusyError);
			await expect(backend.list("sub/deep")).rejects.toBeInstanceOf(
				KDriveBusyError,
			);
			const error = await backend.stat("sub/deep/partial.md").catch((e) => e);
			expect(error).toBeInstanceOf(KDriveBusyError);
			expect(error.code).toBe("network");
		},
	);

	it.each([{ noDepth: false }, { noDepth: true }])(
		"rejects when a folder with children has an unknown status (%o)",
		async (options) => {
			const tree = sampleTree();
			tree[11] = [
				file(20, "Note.md"),
				{ ...dir(21, "sub"), status: "moving" },
				file(22, "b.md"),
			];
			const { backend } = setup(tree, config.remoteFolder, options);
			await expect(backend.listAll()).rejects.toBeInstanceOf(KDriveBusyError);
			await expect(backend.stat("sub")).rejects.toBeInstanceOf(KDriveBusyError);
		},
	);

	it.each([[[31]], [[20, 21, 22, 30, 31, 40]]])(
		"falls back to the walk when depth items are orphaned (%o)",
		async (orphans) => {
			const { backend, drive } = setup(sampleTree(), config.remoteFolder, {
				orphans,
			});
			expect((await backend.listAll()).map((e) => e.path).sort()).toEqual(
				allPaths,
			);
			expect(drive.requests.some((r) => r.url.includes("/30/files"))).toBe(
				true,
			);
		},
	);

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
});

const fakeConfig = {
	driveId: FAKE_DRIVE_ID,
	token: FAKE_TOKEN,
	remoteFolder: "/Private/vault",
};

function fakeBackend(options: FakeKDriveOptions = {}) {
	const drive = new FakeKDrive(options);
	drive.mkdirs("Private/vault");
	const backend = new KDriveBackend(
		new KDriveConnection(fakeConfig, drive.request),
	);
	return { drive, backend };
}

runBackendContractTests(
	"KDriveBackend (fake API)",
	() => fakeBackend().backend,
);
runBackendContractTests(
	"KDriveBackend (fake API, case-only renames conflict)",
	() => fakeBackend({ caseOnlyRenameConflict: true }).backend,
);

describe("KDriveBackend mutations", () => {
	const bytes = (text: string) =>
		new TextEncoder().encode(text).buffer as ArrayBuffer;
	const MTIME = 1_700_000_123_456;
	const lastRequest = (drive: FakeKDrive, pattern: RegExp) => {
		const found = drive.requests.filter((r) => pattern.test(r.url)).pop();
		if (!found) {
			throw new Error(`no request matching ${pattern}`);
		}
		return { ...found, url: new URL(found.url) };
	};

	it("overwrites the checked file by id with If-Match", async () => {
		const { backend, drive } = fakeBackend();
		const entry = await backend.write("a.md", bytes("x"), { mtime: MTIME });
		await backend.write("a.md", bytes("y"), { mtime: MTIME, expected: entry });
		const upload = lastRequest(drive, /\/upload\?/);
		expect(upload.url.searchParams.get("file_id")).toBe(entry.id);
		expect(upload.url.searchParams.has("conflict")).toBe(false);
		expect(upload.headers["If-Match"]).toMatch(/^[0-9a-f]{16}$/);
	});

	it("rejects an overwrite when the file changes after the check", async () => {
		const { backend, drive } = fakeBackend();
		const entry = await backend.write("a.md", bytes("x"), { mtime: MTIME });
		const request = drive.request;
		const racing = new KDriveBackend(
			new KDriveConnection(fakeConfig, async (req) => {
				if (req.url.includes("/upload?")) {
					drive.edit(Number(entry.id), "theirs");
				}
				return request(req);
			}),
		);
		await expect(
			racing.write("a.md", bytes("mine"), { mtime: MTIME, expected: entry }),
		).rejects.toBeInstanceOf(ConflictError);
		expect(new TextDecoder().decode(await backend.read("a.md"))).toBe("theirs");
	});

	it.each([
		["renamed", { name: "other.md" }],
		["moved", { parent: "dir" }],
		["trashed", { trash: true }],
	] as const)(
		"rejects an overwrite when the file is %s before the upload",
		async (_, change) => {
			const { backend, drive } = fakeBackend();
			const dir = await backend.mkdir("dir");
			const entry = await backend.write("a.md", bytes("x"), { mtime: MTIME });
			const request = drive.request;
			const racing = new KDriveBackend(
				new KDriveConnection(fakeConfig, async (req) => {
					if (req.url.includes("/upload?")) {
						drive.move(Number(entry.id), {
							name: "name" in change ? change.name : undefined,
							parent: "parent" in change ? Number(dir.id) : undefined,
							trash: "trash" in change,
						});
					}
					return request(req);
				}),
			);
			await expect(
				racing.write("a.md", bytes("y"), { mtime: MTIME, expected: entry }),
			).rejects.toBeInstanceOf(ConflictError);
			expect(await racing.stat("a.md")).toBeNull();
			await expect(racing.read("a.md")).rejects.toBeInstanceOf(NotFoundError);
		},
	);

	it("overwrites by name when kDrive reports no ETag", async () => {
		const { backend, drive } = fakeBackend({ withoutEtag: true });
		const entry = await backend.write("a.md", bytes("x"), { mtime: MTIME });
		await backend.write("a.md", bytes("y"), { mtime: MTIME, expected: entry });
		const upload = lastRequest(drive, /\/upload\?/);
		expect(upload.url.searchParams.get("conflict")).toBe("version");
		expect(upload.headers["If-Match"]).toBeUndefined();
		expect(new TextDecoder().decode(await backend.read("a.md"))).toBe("y");
	});

	it("reports locked items as busy", async () => {
		const { backend, drive } = fakeBackend();
		const entry = await backend.write("a.md", bytes("x"), { mtime: MTIME });
		drive.locked.add(Number(entry.id));
		for (const attempt of [
			backend.write("a.md", bytes("y"), { mtime: MTIME, expected: entry }),
			backend.write("a.md", bytes("y"), { mtime: MTIME }),
			backend.rename("a.md", "b.md"),
			backend.delete("a.md"),
		]) {
			await expect(attempt).rejects.toBeInstanceOf(KDriveBusyError);
		}
	});

	it("restores the name when a case-only rename fails halfway", async () => {
		const { backend, drive } = fakeBackend({ caseOnlyRenameConflict: true });
		await backend.write("Note.md", bytes("x"), { mtime: MTIME });
		let renames = 0;
		const flaky = new KDriveBackend(
			new KDriveConnection(fakeConfig, async (req) =>
				req.url.endsWith("/rename") && ++renames === 3
					? json(500, { result: "error", error: { code: "x" } })
					: drive.request(req),
			),
		);
		await expect(flaky.rename("Note.md", "note.md")).rejects.toThrow(
			/server error/,
		);
		expect((await backend.list("")).map((e) => e.path)).toEqual(["Note.md"]);
	});

	it("uploads with the mtime in seconds and the right conflict mode", async () => {
		const { backend, drive } = fakeBackend();
		await backend.write("a.md", bytes("hi"), { mtime: MTIME, expected: null });
		let upload = lastRequest(drive, /\/upload\?/);
		expect(Object.fromEntries(upload.url.searchParams)).toMatchObject({
			file_name: "a.md",
			total_size: "2",
			conflict: "error",
			last_modified_at: "1700000123",
		});
		expect(upload.contentType).toBe("application/octet-stream");
		await backend.write("a.md", bytes("x"), { mtime: MTIME });
		upload = lastRequest(drive, /\/upload\?/);
		expect(upload.url.searchParams.get("conflict")).toBe("version");
	});

	it("never overwrites in a create-only write that loses a race", async () => {
		const { backend, drive } = fakeBackend();
		const vault = drive.mkdirs("Private/vault");
		// Another client creates the file between the stat and the upload.
		const request = drive.request;
		drive.request = async (req) => {
			if (req.url.includes("/upload?")) {
				drive.request = request;
				await new KDriveClient(FAKE_DRIVE_ID, FAKE_TOKEN, request).upload(
					{
						directoryId: vault,
						fileName: "a.md",
						conflict: "error",
						lastModifiedAt: 1,
					},
					bytes("theirs"),
				);
			}
			return request(req);
		};
		const backend2 = new KDriveBackend(
			new KDriveConnection(fakeConfig, (req) => drive.request(req)),
		);
		await expect(
			backend2.write("a.md", bytes("mine"), { mtime: MTIME, expected: null }),
		).rejects.toBeInstanceOf(ConflictError);
		expect(new TextDecoder().decode(await backend.read("a.md"))).toBe("theirs");
	});

	it("fetches the hash when the upload response lacks it", async () => {
		const { backend } = fakeBackend({ uploadWithoutHash: true });
		const entry = await backend.write("a.md", bytes("x"), { mtime: MTIME });
		expect(entry.revision).toMatch(/^xxh3:/);
		expect((await backend.stat("a.md"))?.revision).toBe(entry.revision);
	});

	it("rejects a name that differs only in case from an existing one", async () => {
		const { backend } = fakeBackend();
		await backend.write("Note.md", bytes("x"), { mtime: MTIME });
		await backend.mkdir("Dir");
		await expect(
			backend.write("note.md", bytes("y"), { mtime: MTIME }),
		).rejects.toThrow(/differs only in case/);
		await expect(backend.mkdir("dir")).rejects.toBeInstanceOf(ConflictError);
		await expect(backend.rename("Note.md", "dir")).rejects.toBeInstanceOf(
			ConflictError,
		);
		expect(new TextDecoder().decode(await backend.read("Note.md"))).toBe("x");
	});

	it("rejects files over the single-request upload limit", async () => {
		const { backend, drive } = fakeBackend();
		const huge = { byteLength: KDRIVE_MAX_UPLOAD_BYTES + 1 } as ArrayBuffer;
		await expect(
			backend.write("big.bin", huge, { mtime: MTIME }),
		).rejects.toThrow(/larger than 1 GB/);
		expect(drive.requests.some((r) => r.url.includes("/upload"))).toBe(false);
	});

	it("follows the download redirect without sending the token", async () => {
		const { backend, drive } = fakeBackend();
		await backend.write("a.md", bytes("hello"), { mtime: MTIME });
		expect(new TextDecoder().decode(await backend.read("a.md"))).toBe("hello");
		const hops = drive.requests.slice(-2);
		expect(hops[0]?.url).toMatch(/\/2\/drive\/42\/files\/\d+\/download$/);
		expect(hops[0]?.headers.Authorization).toBe(`Bearer ${FAKE_TOKEN}`);
		expect(hops[1]?.url).toMatch(/^https:\/\/download\.example\//);
		expect(hops[1]?.headers.Authorization).toBeUndefined();
	});

	it("reads a file whose cached id went stale", async () => {
		const { backend, drive } = fakeBackend();
		await backend.write("a.md", bytes("old"), { mtime: MTIME });
		// Replace the file through another connection to the same drive.
		const backend2 = new KDriveBackend(
			new KDriveConnection(fakeConfig, drive.request),
		);
		await backend2.delete("a.md");
		await backend2.write("a.md", bytes("new"), { mtime: MTIME });
		expect(new TextDecoder().decode(await backend.read("a.md"))).toBe("new");
	});

	it("moves to another folder and renames in one request", async () => {
		const { backend, drive } = fakeBackend();
		await backend.mkdir("dir");
		await backend.write("a.md", bytes("x"), { mtime: MTIME });
		const entry = await backend.rename("a.md", "dir/b.md");
		const move = lastRequest(drive, /\/move\//);
		expect(JSON.parse(String(move.body))).toEqual({
			name: "b.md",
			conflict: "error",
		});
		expect(entry).toMatchObject({ path: "dir/b.md", mtime: 1_700_000_123_000 });
		expect(drive.requests.some((r) => r.url.endsWith("/rename"))).toBe(false);
	});

	it("keeps the path cache consistent after mutations", async () => {
		const { backend } = fakeBackend();
		await backend.mkdir("a/b");
		await backend.write("a/b/x.md", bytes("x"), { mtime: MTIME });
		await backend.rename("a", "c");
		await backend.mkdir("a");
		await backend.write("a/y.md", bytes("y"), { mtime: MTIME });
		expect(new TextDecoder().decode(await backend.read("c/b/x.md"))).toBe("x");
		await expect(backend.read("a/b/x.md")).rejects.toBeInstanceOf(
			NotFoundError,
		);
		await backend.delete("c/b");
		await expect(backend.read("c/b/x.md")).rejects.toBeInstanceOf(
			NotFoundError,
		);
		expect((await listTree(backend)).map((e) => e.path).sort()).toEqual([
			"a",
			"a/y.md",
			"c",
		]);
	});

	it("moves deleted items to the trash and tolerates a racing delete", async () => {
		const { backend, drive } = fakeBackend();
		await backend.write("a.md", bytes("x"), { mtime: MTIME });
		const request = drive.request;
		drive.request = async (req) =>
			req.method === "DELETE"
				? json(404, { result: "error", error: { code: "object_not_found" } })
				: request(req);
		const racing = new KDriveBackend(
			new KDriveConnection(fakeConfig, (req) => drive.request(req)),
		);
		await expect(racing.delete("a.md")).resolves.toBeUndefined();
		drive.request = request;
		await backend.delete("a.md");
		expect(lastRequest(drive, /\/files\/\d+$/).method).toBe("DELETE");
	});

	it("rejects mutating the root folder", async () => {
		const { backend } = fakeBackend();
		await expect(
			backend.write("", bytes("x"), { mtime: MTIME }),
		).rejects.toBeInstanceOf(InvalidPathError);
		await expect(backend.delete("")).rejects.toBeInstanceOf(InvalidPathError);
		await expect(backend.rename("", "x")).rejects.toBeInstanceOf(
			InvalidPathError,
		);
		expect(await backend.mkdir("")).toMatchObject({ path: "", kind: "folder" });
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

describe("KDriveClient pagination", () => {
	it("rejects a repeated cursor instead of looping", async () => {
		let calls = 0;
		const client = new KDriveClient("42", "secret", async () => {
			calls++;
			return ok([{ id: calls }], { has_more: true, cursor: "same" });
		});
		await expect(client.listChildren(5)).rejects.toThrow(/same page cursor/);
		expect(calls).toBe(2);
	});

	it.each([null, undefined, "", 42])(
		"rejects more items without a usable cursor (%s)",
		async (cursor) => {
			const client = new KDriveClient("42", "secret", async () =>
				ok([{ id: 1 }], { has_more: true, cursor }),
			);
			await expect(client.listChildren(5)).rejects.toBeInstanceOf(
				OtherBackendError,
			);
			await expect(client.listDescendants(5)).rejects.toThrow(/page cursor/);
		},
	);
});

describe("KDriveBackend changesSince", () => {
	const bytes = (text: string) =>
		new TextEncoder().encode(text).buffer as ArrayBuffer;
	const MTIME = 1_700_000_123_456;

	async function start(options: FakeKDriveOptions = {}) {
		const { drive, backend } = fakeBackend(options);
		const vault = drive.mkdirs("Private/vault");
		const begin = await backend.changesSince(null);
		if (begin.type !== "changes") throw new Error("expected changes");
		let cursor = begin.cursor;
		/** Returns the changes since the previous call. */
		const next = async () => {
			const result = await backend.changesSince(cursor);
			if (result.type !== "changes") throw new Error("expected changes");
			cursor = result.cursor;
			return result.changes;
		};
		return { drive, backend, vault, next, cursor: () => cursor };
	}

	it("reports a renamed folder as one move and edits as changes", async () => {
		const { drive, backend, next } = await start();
		await backend.mkdir("a/sub");
		const file = await backend.write("a/sub/x.md", bytes("x"), {
			mtime: MTIME,
		});
		await next();
		const folderId = drive.mkdirs("Private/vault/a");
		drive.move(folderId, { name: "b" });
		drive.edit(Number(file.id), "edited");
		// The edit inside the moved folder touches its new path.
		const changes = await next();
		expect(changes.map((c) => c.type)).toEqual([
			"deleted",
			"changed",
			"changed",
			"changed",
		]);
		expect(changes[0]).toEqual({ type: "deleted", path: "a", kind: "folder" });
		expect(
			changes.slice(1).map((c) => c.type === "changed" && c.entry.path),
		).toEqual(["b", "b/sub", "b/sub/x.md"]);

		drive.move(folderId, { name: "c" });
		const moved = await next();
		expect(moved[0]).toEqual({
			type: "moved",
			from: "b",
			entry: expect.objectContaining({ path: "c", kind: "folder" }),
		});
		// The subtree too, in case the old path was never known.
		expect(
			moved.slice(1).map((c) => c.type === "changed" && c.entry.path),
		).toEqual(["c/sub", "c/sub/x.md"]);
	});

	it("reports folders moved in or restored with their subtree", async () => {
		const { drive, vault, next } = await start();
		const outside = drive.mkdirs("Private/other/deep");
		drive.addFile(outside, "y.md", "y");
		await next();
		const other = drive.mkdirs("Private/other");
		drive.move(other, { parent: vault });
		const paths = (changes: Awaited<ReturnType<typeof next>>) =>
			changes.map((c) => (c.type === "deleted" ? `-${c.path}` : c.entry.path));
		expect(paths(await next())).toEqual([
			"other",
			"other/deep",
			"other/deep/y.md",
		]);

		drive.move(other, { trash: true });
		expect(await next()).toEqual([
			{ type: "deleted", path: "other", kind: "folder" },
		]);
		drive.move(other, { trash: false });
		expect(paths(await next())).toEqual([
			"other",
			"other/deep",
			"other/deep/y.md",
		]);
		drive.move(other, { parent: drive.mkdirs("Private") });
		expect(await next()).toEqual([
			{ type: "deleted", path: "other", kind: "folder" },
		]);
	});

	it("ignores changes outside the remote folder", async () => {
		const { drive, next } = await start();
		drive.addFile(drive.mkdirs("Private/elsewhere"), "z.md", "z");
		expect(await next()).toEqual([]);
	});

	it("reports the current state, not each activity", async () => {
		const { drive, backend, vault, next } = await start();
		const old = await backend.write("a.md", bytes("old"), { mtime: MTIME });
		await next();
		await backend.delete("a.md");
		drive.addFile(vault, "a.md", "new");
		const changes = await next();
		expect(changes).toEqual([
			{ type: "changed", entry: expect.objectContaining({ path: "a.md" }) },
		]);
		expect(changes[0]?.type === "changed" && changes[0].entry.id).not.toBe(
			old.id,
		);
	});

	it("reports an activity recorded late within the overlap", async () => {
		const { drive, vault, next } = await start();
		drive.clock += 1000;
		await next();
		// Logged now, but dated before the previous request.
		drive.addFile(vault, "late.md", "x");
		const { activities } = drive;
		const late = activities[activities.length - 1];
		if (late) late.created_at = drive.clock - 200;
		expect(await next()).toEqual([
			{ type: "changed", entry: expect.objectContaining({ path: "late.md" }) },
		]);
		expect(await next()).toEqual([]);
	});

	it("rejects busy items like a listing does", async () => {
		const { drive, vault, backend, cursor } = await start();
		const id = drive.addFile(vault, "big.bin", "x");
		drive.uploading.add(id);
		await expect(backend.changesSince(cursor())).rejects.toBeInstanceOf(
			KDriveBusyError,
		);
		drive.uploading.delete(id);
		expect(await backend.changesSince(cursor())).toMatchObject({
			type: "changes",
			changes: [{ type: "changed" }],
		});
	});

	describe("asks for a full listing", () => {
		const activity = (extra: Record<string, unknown>) => ({
			id: 10_000,
			created_at: 1_700_000_000,
			action: "file_update",
			file_id: 9_999,
			new_path: "/Private/vault/x.md",
			file: null,
			...extra,
		});

		it.each([
			["an unknown action", { action: "file_teleport" }],
			["a rename seen by an external user", { action: "file_rename_alias" }],
			["a path outside the folder", { new_path: "/Elsewhere/x.md" }],
			["a missing path", { new_path: undefined }],
			["a move without its old path", { action: "file_move" }],
			["a timestamp as text", { created_at: "2023-11-14T22:13:20Z" }],
			["a timestamp in milliseconds", { created_at: 1_700_000_000_000 }],
		])("for %s", async (_, extra) => {
			const { drive, backend, cursor } = await start({
				unscopedActivities: true,
			});
			drive.activities.push(activity(extra));
			expect(await backend.changesSince(cursor())).toEqual({ type: "reset" });
		});

		it("without file details (with=file ignored)", async () => {
			const { drive, backend, vault, cursor } = await start({
				withoutFileDetails: true,
			});
			drive.addFile(vault, "a.md", "a");
			expect(await backend.changesSince(cursor())).toEqual({ type: "reset" });
		});

		it("for an activity of the remote folder itself", async () => {
			const { drive, backend, vault, cursor } = await start();
			drive.activities.push(
				activity({ file_id: vault, new_path: "/Private/vault" }),
			);
			expect(await backend.changesSince(cursor())).toEqual({ type: "reset" });
		});

		it("for an old cursor", async () => {
			const { drive, backend, cursor } = await start();
			drive.clock += 8 * 24 * 3600;
			expect(await backend.changesSince(cursor())).toEqual({ type: "reset" });
		});

		it("when the remote folder was replaced", async () => {
			const { drive, backend, vault, cursor } = await start();
			drive.move(vault, { trash: true });
			drive.mkdirs("Private/vault");
			expect(await backend.changesSince(cursor())).toEqual({ type: "reset" });
			// The next attempt resolves the new folder and starts over.
			expect(await backend.changesSince(null)).toMatchObject({
				type: "changes",
			});
		});

		it("without access to the activity endpoint or server time", async () => {
			for (const options of [
				{ withoutActivities: true },
				{ forbiddenActivities: true },
				{ withoutResponseAt: true },
			]) {
				const { backend } = fakeBackend(options);
				expect(await backend.changesSince(null)).toEqual({ type: "reset" });
			}
		});

		it("for a live item not at the path the log names", async () => {
			const drive = new FakeKDrive();
			const backend = new KDriveBackend(
				new KDriveConnection(
					{ ...fakeConfig, remoteFolder: "" },
					drive.request,
				),
			);
			const begin = await backend.changesSince(null);
			if (begin.type !== "changes") throw new Error("expected changes");
			drive.addFile(1, "top.md", "t");
			const logged = drive.activities[drive.activities.length - 1];
			if (logged) logged.new_path = "/My kDrive/top.md";
			expect(await backend.changesSince(begin.cursor)).toEqual({
				type: "reset",
			});
		});

		it("when too many activities would enlarge the cursor", async () => {
			const { drive, backend, vault, cursor } = await start();
			for (let i = 0; i <= 1000; i++) {
				drive.log("file_access", vault);
			}
			expect(await backend.changesSince(cursor())).toEqual({ type: "reset" });
		});

		it("for a cursor of another format", async () => {
			const { backend, cursor } = await start();
			const other = cursor().replace(/^kdrive-activities\.v1/, "x");
			expect(await backend.changesSince(other)).toEqual({ type: "reset" });
		});
	});

	it("keeps a snapshot in step with listings despite racing moves", async () => {
		const { drive, backend, vault } = await start();
		const a = drive.mkdirs("Private/vault/a");
		drive.addFile(drive.mkdirs("Private/vault/a/sub"), "x.md", "x");
		const snapshot = new Map<string, string | undefined>();
		const relist = async () => {
			snapshot.clear();
			for (const e of await listTree(backend)) snapshot.set(e.path, e.id);
		};
		let cursor = "";
		const sync = async () => {
			const result = await backend.changesSince(cursor);
			if (result.type === "reset") {
				const begin = await backend.changesSince(null);
				if (begin.type !== "changes") throw new Error("expected changes");
				cursor = begin.cursor;
				await relist();
				return;
			}
			cursor = result.cursor;
			for (const c of result.changes) {
				const gone =
					c.type === "changed"
						? undefined
						: c.type === "moved"
							? c.from
							: c.path;
				if (gone !== undefined) {
					for (const p of [...snapshot.keys()]) {
						if (p === gone || p.startsWith(`${gone}/`)) {
							const rest = p.slice(gone.length);
							snapshot.delete(p);
							if (c.type === "moved" && rest !== "") {
								snapshot.set(c.entry.path + rest, undefined);
							}
						}
					}
				}
				if (c.type !== "deleted") snapshot.set(c.entry.path, c.entry.id);
			}
		};
		const begin = await backend.changesSince(null);
		if (begin.type !== "changes") throw new Error("expected changes");
		cursor = begin.cursor;
		await relist();
		const steps: [() => void, () => void][] = [
			[() => drive.move(a, { name: "b" }), () => drive.move(a, { name: "c" })],
			[() => drive.move(a, { name: "d" }), () => undefined],
			[
				() => drive.move(a, { parent: drive.mkdirs("Private") }),
				() => drive.move(a, { parent: vault }),
			],
			[
				() => drive.move(a, { trash: true }),
				() => drive.move(a, { trash: false }),
			],
		];
		for (const [before, during] of steps) {
			before();
			drive.afterActivities = () => {
				drive.afterActivities = undefined;
				during();
			};
			await sync();
			await sync();
			const listed = new Map(
				(await listTree(backend)).map((e) => [e.path, e.id]),
			);
			expect([...snapshot.keys()].sort()).toEqual([...listed.keys()].sort());
		}
	});

	it("reads the log of the drive root without a folder id", async () => {
		const drive = new FakeKDrive();
		const backend = new KDriveBackend(
			new KDriveConnection({ ...fakeConfig, remoteFolder: "" }, drive.request),
		);
		const begin = await backend.changesSince(null);
		if (begin.type !== "changes") throw new Error("expected changes");
		drive.addFile(1, "top.md", "t");
		expect(await backend.changesSince(begin.cursor)).toMatchObject({
			type: "changes",
			changes: [{ type: "changed", entry: { path: "top.md" } }],
		});
		expect(
			drive.requests.some((r) =>
				new URL(r.url).pathname.endsWith("/files/activities"),
			),
		).toBe(true);
	});
});
