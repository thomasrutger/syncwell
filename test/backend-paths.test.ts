import { describe, expect, it } from "vitest";
import {
	baseName,
	joinPath,
	normalisePath,
	parentPath,
} from "../src/backends/backend";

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
		expect(() => normalisePath("../secret.md")).toThrow();
		expect(() => normalisePath("notes/../x.md")).toThrow();
	});

	it("keeps names that merely contain dots", () => {
		expect(normalisePath("..hidden/a..b.md")).toBe("..hidden/a..b.md");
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
	});

	it("returns the base name", () => {
		expect(baseName("notes/daily/a.md")).toBe("a.md");
		expect(baseName("a.md")).toBe("a.md");
	});
});
