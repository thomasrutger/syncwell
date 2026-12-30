import { describe, expect, it } from "vitest";
import { ConflictError, listTree, NotFoundError } from "../backends/backend";
import { runBackendContractTests } from "../backends/contract.test-helpers";
import { FakeAdapter } from "./fake-adapter.test-helpers";
import { VaultBackend } from "./vault-backend";

const bytes = (text: string): ArrayBuffer =>
	new TextEncoder().encode(text).buffer as ArrayBuffer;
const text = (data: ArrayBuffer): string => new TextDecoder().decode(data);

function setup(trashOption?: string) {
	const adapter = new FakeAdapter();
	const backend = new VaultBackend(adapter, {
		trashOption: () => trashOption,
	});
	return { adapter, backend };
}

describe("VaultBackend", () => {
	it("lists hidden files and folders but not the local trash", async () => {
		const { adapter, backend } = setup();
		adapter.folder(".obsidian");
		adapter.file(".obsidian/app.json", "{}");
		adapter.folder("notes");
		adapter.file("notes/a.md", "abc", 1234);
		adapter.folder(".trash");
		adapter.file(".trash/old.md", "x");

		const paths = (await listTree(backend)).map((e) => e.path).sort();
		expect(paths).toEqual([
			".obsidian",
			".obsidian/app.json",
			"notes",
			"notes/a.md",
		]);
		expect(await backend.list("notes")).toEqual([
			{ path: "notes/a.md", kind: "file", size: 3, mtime: 1234 },
		]);
		await expect(backend.list("missing")).rejects.toThrow(NotFoundError);
		await expect(backend.list("notes/a.md")).rejects.toThrow(NotFoundError);
	});

	it("stats the root, files and missing paths", async () => {
		const { adapter, backend } = setup();
		adapter.file("a.md", "abc");
		expect(await backend.stat("")).toMatchObject({ path: "", kind: "folder" });
		expect(await backend.stat("a.md")).toEqual({
			path: "a.md",
			kind: "file",
			size: 3,
			mtime: 1000,
		});
		expect(await backend.stat("b.md")).toBeNull();
	});

	it("reads binary content", async () => {
		const { adapter, backend } = setup();
		adapter.file("a.md", "hello");
		expect(text(await backend.read("a.md"))).toBe("hello");
		await expect(backend.read("b.md")).rejects.toThrow(NotFoundError);
	});

	it("writes with the requested mtime and returns the stored entry", async () => {
		const { adapter, backend } = setup();
		const entry = await backend.write("a.md", bytes("hi"), { mtime: 12345 });
		expect(entry).toEqual({
			path: "a.md",
			kind: "file",
			size: 2,
			mtime: 12000,
		});
		expect(await backend.stat("a.md")).toEqual(entry);
		expect(text(await adapter.readBinary("a.md"))).toBe("hi");
	});

	it("checks write preconditions before writing", async () => {
		const { adapter, backend } = setup();
		adapter.file("a.md", "abc", 1000);
		adapter.folder("dir");

		await expect(
			backend.write("a.md", bytes("x"), { mtime: 1, expected: null }),
		).rejects.toThrow(ConflictError);
		await expect(
			backend.write("a.md", bytes("x"), {
				mtime: 1,
				expected: { size: 3, mtime: 999 },
			}),
		).rejects.toThrow(ConflictError);
		await expect(
			backend.write("new.md", bytes("x"), {
				mtime: 1,
				expected: { size: 3, mtime: 1000 },
			}),
		).rejects.toThrow(ConflictError);
		await expect(
			backend.write("dir", bytes("x"), { mtime: 1 }),
		).rejects.toThrow(ConflictError);
		await expect(
			backend.write("missing/a.md", bytes("x"), { mtime: 1 }),
		).rejects.toThrow(NotFoundError);
		expect(text(await adapter.readBinary("a.md"))).toBe("abc");

		await backend.write("a.md", bytes("x"), {
			mtime: 2000,
			expected: { size: 3, mtime: 1000 },
		});
		await backend.write("b.md", bytes("y"), { mtime: 2000, expected: null });
		expect(text(await adapter.readBinary("a.md"))).toBe("x");
		expect(text(await adapter.readBinary("b.md"))).toBe("y");
	});

	it("creates folders with missing parents", async () => {
		const { adapter, backend } = setup();
		adapter.file("f", "x");
		expect(await backend.mkdir("a/b/c")).toMatchObject({
			path: "a/b/c",
			kind: "folder",
		});
		expect((await backend.stat("a/b"))?.kind).toBe("folder");
		await expect(backend.mkdir("a/b")).resolves.toMatchObject({
			kind: "folder",
		});
		await expect(backend.mkdir("f/g")).rejects.toThrow(ConflictError);
	});

	it("renames files and folders with preconditions", async () => {
		const { adapter, backend } = setup();
		adapter.folder("dir");
		adapter.file("dir/a.md", "abc", 1000);
		adapter.file("b.md", "b");

		await expect(backend.rename("dir/a.md", "b.md")).rejects.toThrow(
			ConflictError,
		);
		await expect(
			backend.rename("dir/a.md", "c.md", {
				expected: { size: 9, mtime: 1000 },
			}),
		).rejects.toThrow(ConflictError);
		await expect(backend.rename("x.md", "c.md")).rejects.toThrow(NotFoundError);
		await expect(backend.rename("b.md", "nope/b.md")).rejects.toThrow(
			NotFoundError,
		);

		expect(
			await backend.rename("dir/a.md", "c.md", {
				expected: { size: 3, mtime: 1000 },
			}),
		).toMatchObject({ path: "c.md", kind: "file", size: 3 });
		expect(await backend.rename("dir", "Dir2")).toMatchObject({
			kind: "folder",
		});
	});

	it("renames when only the case changes", async () => {
		const { adapter, backend } = setup();
		adapter.file("note.md", "abc");
		expect(await backend.rename("note.md", "Note.md")).toMatchObject({
			path: "Note.md",
		});
		expect([...adapter.nodes.keys()]).toEqual(["Note.md"]);

		adapter.file("note.md", "other");
		await expect(backend.rename("note.md", "Note.md")).rejects.toThrow(
			ConflictError,
		);
	});

	it("deletes to the system trash when configured", async () => {
		const { adapter, backend } = setup("system");
		adapter.file("a.md", "abc");
		await backend.delete("a.md");
		expect(adapter.systemTrash).toEqual(["a.md"]);
		expect(await backend.stat("a.md")).toBeNull();
	});

	it.each([
		["local", true],
		["none", true],
		["system", false],
	])(
		"deletes to the local trash (setting %s, system trash works: %s)",
		async (option, works) => {
			const { adapter, backend } = setup(option);
			adapter.systemTrashWorks = works;
			adapter.folder("dir");
			adapter.file("dir/a.md", "abc");
			await backend.delete("dir");
			expect(await backend.stat("dir")).toBeNull();
			expect(text(await adapter.readBinary(".trash/dir/a.md"))).toBe("abc");
		},
	);

	it("deletes idempotently and checks preconditions", async () => {
		const { adapter, backend } = setup("local");
		await expect(backend.delete("missing.md")).resolves.toBeUndefined();
		adapter.file("a.md", "abc", 1000);
		await expect(
			backend.delete("a.md", { expected: { size: 3, mtime: 2000 } }),
		).rejects.toThrow(ConflictError);
		expect(await backend.stat("a.md")).not.toBeNull();
		await backend.delete("a.md", { expected: { size: 3, mtime: 1000 } });
		expect(await backend.stat("a.md")).toBeNull();
	});

	it("lists and operates on non-NFC names by their on-disk path", async () => {
		const { adapter, backend } = setup("local");
		const cafe = "cafe\u0301";
		adapter.folder(cafe);
		adapter.file(`${cafe}/re\u0301sume\u0301.md`, "abc", 1000);
		const nfcFolder = cafe.normalize("NFC");
		const nfcFile = `${nfcFolder}/${"re\u0301sume\u0301.md".normalize("NFC")}`;

		expect((await listTree(backend)).map((e) => e.path)).toEqual([
			nfcFolder,
			nfcFile,
		]);
		expect(text(await backend.read(nfcFile))).toBe("abc");
		await backend.write(nfcFile, bytes("new"), {
			mtime: 2000,
			expected: { size: 3, mtime: 1000 },
		});
		await backend.write(`${nfcFolder}/b.md`, bytes("b"), { mtime: 2000 });
		expect(text(await adapter.readBinary(`${cafe}/b.md`))).toBe("b");
		await backend.delete(nfcFolder);
		expect(await backend.stat(nfcFolder)).toBeNull();
		expect(text(await adapter.readBinary(`.trash/${cafe}/b.md`))).toBe("b");
	});

	it("falls back to the NFC name when a remembered name is stale", async () => {
		const { adapter, backend } = setup();
		const nfd = "re\u0301sume\u0301.md";
		const nfc = nfd.normalize("NFC");
		adapter.file(nfd, "abc", 1000);
		await backend.list("");
		await adapter.rename(nfd, nfc);

		expect(await backend.stat(nfc)).toMatchObject({ path: nfc, size: 3 });
		await backend.write(nfc, bytes("new"), { mtime: 2000 });
		expect([...adapter.nodes.keys()]).toEqual([nfc]);

		await adapter.rename(nfc, nfd);
		await backend.list("");
		await adapter.rename(nfd, nfc);
		await backend.list("");
		expect(text(await backend.read(nfc))).toBe("new");
	});

	it("keeps non-NFC children reachable after a folder rename", async () => {
		const { adapter, backend } = setup();
		const nfd = "re\u0301sume\u0301.md";
		const nfc = nfd.normalize("NFC");
		adapter.folder("dir");
		adapter.file(`dir/${nfd}`, "abc");
		await listTree(backend);

		await backend.rename("dir", "moved");
		expect(text(await backend.read(`moved/${nfc}`))).toBe("abc");
		await backend.rename(`moved/${nfc}`, "plain.md");
		expect(text(await adapter.readBinary("plain.md"))).toBe("abc");
	});

	it("reports listed entries it cannot stat instead of dropping them", async () => {
		const { adapter, backend } = setup();
		adapter.file("a.md", "abc");
		adapter.stat = async () => null;
		await expect(backend.list("")).rejects.toMatchObject({ code: "other" });
	});

	it("defaults to the system trash", async () => {
		const adapter = new FakeAdapter();
		adapter.file("a.md", "abc");
		await new VaultBackend(adapter).delete("a.md");
		expect(adapter.systemTrash).toEqual(["a.md"]);
	});

	it("restores the original name when a case-only rename fails", async () => {
		const { adapter, backend } = setup();
		adapter.file("note.md", "abc");
		const rename = adapter.rename.bind(adapter);
		adapter.rename = async (from, to) => {
			if (to === "Note.md") {
				throw new Error("busy");
			}
			await rename(from, to);
		};
		await expect(backend.rename("note.md", "Note.md")).rejects.toMatchObject({
			code: "other",
		});
		expect([...adapter.nodes.keys()]).toEqual(["note.md"]);
	});

	it("wraps adapter errors in backend errors", async () => {
		const { adapter, backend } = setup();
		adapter.stat = async () => {
			throw new Error("disk on fire");
		};
		await expect(backend.stat("a.md")).rejects.toMatchObject({ code: "other" });
		await expect(backend.checkConnection()).resolves.toBeUndefined();
	});
});

runBackendContractTests(
	"VaultBackend (fake adapter)",
	() => new VaultBackend(new FakeAdapter(), { trashOption: () => "local" }),
);
