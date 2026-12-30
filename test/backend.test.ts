import { describe, expect, it } from "vitest";
import {
	type Backend,
	baseName,
	type Entry,
	InvalidPathError,
	joinPath,
	listTree,
	matchesExpected,
	normalisePath,
	parentPath,
	pathKey,
} from "../src/backends/backend";

const file = (path: string, extra: Partial<Entry> = {}): Entry => ({
	path,
	kind: "file",
	size: 3,
	mtime: 1000,
	...extra,
});

describe("normalisePath", () => {
	it("strips leading, trailing and repeated slashes and . segments", () => {
		expect(normalisePath("/notes//daily/./2024.md/")).toBe(
			"notes/daily/2024.md",
		);
	});

	it("normalises the root to an empty string", () => {
		expect(normalisePath("")).toBe("");
		expect(normalisePath("/")).toBe("");
		expect(normalisePath("./")).toBe("");
	});

	it("converts to Unicode NFC", () => {
		const decomposed = "cafe\u0301.md";
		expect(normalisePath(decomposed)).toBe("caf\u00e9.md");
	});

	it("rejects .. segments", () => {
		expect(() => normalisePath("../secret.md")).toThrow(InvalidPathError);
		expect(() => normalisePath("notes/../x.md")).toThrow();
	});

	it("keeps names that merely contain dots", () => {
		expect(normalisePath("..hidden/a..b.md")).toBe("..hidden/a..b.md");
	});

	it("treats backslashes as name characters", () => {
		expect(normalisePath("a\\b.md")).toBe("a\\b.md");
	});
});

describe("path helpers", () => {
	it("joins and normalises parts", () => {
		expect(joinPath("", "notes/", "/a.md")).toBe("notes/a.md");
		expect(() => joinPath("notes", "..")).toThrow();
	});

	it("returns the parent folder", () => {
		expect(parentPath("notes/daily/a.md")).toBe("notes/daily");
		expect(parentPath("a.md")).toBe("");
		expect(parentPath("")).toBe("");
	});

	it("returns the base name", () => {
		expect(baseName("notes/daily/a.md")).toBe("a.md");
		expect(baseName("a.md")).toBe("a.md");
		expect(baseName("")).toBe("");
	});

	it("builds case-insensitive keys", () => {
		expect(pathKey("/Notes/A.md")).toBe(pathKey("notes/a.md"));
		expect(pathKey("Notes/A.md")).toBe("notes/a.md");
	});
});

describe("matchesExpected", () => {
	it("treats null as must-not-exist", () => {
		expect(matchesExpected(null, null)).toBe(true);
		expect(matchesExpected(file("a.md"), null)).toBe(false);
		expect(matchesExpected(null, { size: 3, mtime: 1000 })).toBe(false);
	});

	it("compares revisions when both sides have one", () => {
		const current = file("a.md", { revision: "r1" });
		expect(
			matchesExpected(current, { revision: "r1", size: 9, mtime: 9 }),
		).toBe(true);
		expect(
			matchesExpected(current, { revision: "r2", size: 3, mtime: 1000 }),
		).toBe(false);
	});

	it("falls back to size and mtime", () => {
		const current = file("a.md");
		expect(
			matchesExpected(current, { revision: "r1", size: 3, mtime: 1000 }),
		).toBe(true);
		expect(matchesExpected(current, { size: 4, mtime: 1000 })).toBe(false);
		expect(matchesExpected(current, { size: 3, mtime: 2000 })).toBe(false);
	});

	it("never matches a folder", () => {
		const folder: Entry = { path: "a", kind: "folder", size: 0, mtime: 1000 };
		expect(matchesExpected(folder, { size: 0, mtime: 1000 })).toBe(false);
	});
});

describe("listTree", () => {
	const tree: Record<string, Entry[]> = {
		"": [{ path: "d", kind: "folder", size: 0, mtime: 0 }, file("a.md")],
		d: [file("d/b.md")],
	};
	const base = {
		mtimePrecisionMs: 1,
		list: async (folder: string) => tree[folder] ?? [],
	} as unknown as Backend;

	it("walks list when listAll is missing", async () => {
		const paths = (await listTree(base)).map((e) => e.path).sort();
		expect(paths).toEqual(["a.md", "d", "d/b.md"]);
	});

	it("prefers listAll", async () => {
		const all = [file("x.md")];
		const backend = { ...base, listAll: async () => all } as Backend;
		expect(await listTree(backend)).toBe(all);
	});
});
