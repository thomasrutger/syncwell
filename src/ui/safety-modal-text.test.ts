import { describe, expect, it } from "vitest";
import { describeChange, describeReason } from "./safety-modal-text";

describe("safety modal text", () => {
	it("describes too many changes with the exceeded limits", () => {
		expect(
			describeReason({
				type: "too-many-changes",
				count: 13,
				deletions: 12,
				overwrites: 1,
				total: 50,
				maxFiles: 10,
				maxPercent: 10,
			}),
		).toBe(
			"This sync would delete 12 files (to the trash) and overwrite 1 file, more than the limit of 10 files or 10% of 50 synced files.",
		);
	});

	it("describes an empty side", () => {
		expect(
			describeReason({
				type: "empty-side",
				side: "remote",
				sideFiles: 0,
				otherFiles: 30,
				stateFiles: 1,
			}),
		).toBe(
			"The remote folder is empty, while the local vault holds 30 files and the last sync recorded 1 file.",
		);
	});

	it("describes a change", () => {
		expect(
			describeChange({ path: "a/b.md", side: "local", change: "delete" }),
		).toBe("Delete locally: a/b.md");
	});
});
