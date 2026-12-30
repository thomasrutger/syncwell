import { describe, expect, it } from "vitest";
import { describeConflictCopies } from "./conflict-notice-text";

describe("describeConflictCopies", () => {
	it("says nothing without new conflict copies", () => {
		expect(describeConflictCopies([])).toBeNull();
	});

	it("lists the copies, summarising long lists", () => {
		expect(describeConflictCopies(["a.conflict-Mac-2026-12-30.md"])).toContain(
			"\na.conflict-Mac-2026-12-30.md",
		);
		const copies = Array.from({ length: 7 }, (_, i) => `n${i}.md`);
		const text = describeConflictCopies(copies) ?? "";
		expect(text).toContain("7 conflicting files");
		expect(text).toContain("n4.md");
		expect(text).not.toContain("n5.md");
		expect(text).toContain("2 more");
	});
});
