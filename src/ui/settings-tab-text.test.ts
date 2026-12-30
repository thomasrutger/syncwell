import { describe, expect, it } from "vitest";
import { AuthError, NotFoundError } from "../backends/backend";
import {
	connectionErrorMessage,
	connectionOkMessage,
	ignorePatternErrors,
} from "./settings-tab-text";

describe("connection messages", () => {
	it("describes success", () => {
		expect(connectionOkMessage("/Private/notes/", false)).toContain(
			"/Private/notes exists",
		);
		expect(connectionOkMessage("", true)).toContain("/ is ready");
	});

	it("adds hints to backend errors", () => {
		expect(connectionErrorMessage(new AuthError("Token rejected."))).toContain(
			"kDrive scope",
		);
		expect(
			connectionErrorMessage(new NotFoundError('Folder "/x" does not exist.')),
		).toContain("Create folder");
		expect(connectionErrorMessage(new Error("boom"))).toContain("boom");
	});
});

describe("ignorePatternErrors", () => {
	it("reports invalid lines with their number", () => {
		expect(ignorePatternErrors("ok/\n# comment\n\n[abc")).toEqual([
			expect.stringMatching(/^Line 4: /),
		]);
		expect(ignorePatternErrors("")).toEqual([]);
	});
});
