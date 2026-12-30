import { describe, expect, it } from "vitest";
import {
	createIgnoreMatcher,
	defaultIgnorePatterns,
	validatePattern,
} from "./ignore";
import { stateFilePaths } from "./state";

function matcher(userPatterns: string[] | string, syncConfigDir = true) {
	return createIgnoreMatcher({ userPatterns, syncConfigDir });
}

describe("glob patterns", () => {
	it("matches a name without slash at any depth", () => {
		const m = matcher(["*.tmp"]);
		expect(m.isIgnored("a.tmp")).toBe(true);
		expect(m.isIgnored("x/y/a.tmp")).toBe(true);
		expect(m.isIgnored("a.tmp.md")).toBe(false);
	});

	it("anchors patterns containing a slash to the root", () => {
		const m = matcher(["notes/*.md", "/top.md"]);
		expect(m.isIgnored("notes/a.md")).toBe(true);
		expect(m.isIgnored("x/notes/a.md")).toBe(false);
		expect(m.isIgnored("notes/sub/a.md")).toBe(false);
		expect(m.isIgnored("top.md")).toBe(true);
		expect(m.isIgnored("x/top.md")).toBe(false);
	});

	it("supports ? and character classes, never matching /", () => {
		const m = matcher(["a?c", "[bx]1", "[!0-9]2", "q[/]r"]);
		expect(m.isIgnored("abc")).toBe(true);
		expect(m.isIgnored("abbc")).toBe(false);
		expect(m.isIgnored("b1")).toBe(true);
		expect(m.isIgnored("c1")).toBe(false);
		expect(m.isIgnored("z2")).toBe(true);
		expect(m.isIgnored("52")).toBe(false);
		expect(m.isIgnored("q/r")).toBe(false);
	});

	it("supports ** at the start, middle and end", () => {
		const m = matcher(["**/cache/x", "a/**/b", "out/**"]);
		expect(m.isIgnored("cache/x")).toBe(true);
		expect(m.isIgnored("p/q/cache/x")).toBe(true);
		expect(m.isIgnored("a/b")).toBe(true);
		expect(m.isIgnored("a/1/2/b")).toBe(true);
		expect(m.isIgnored("a/1/2/bb")).toBe(false);
		expect(m.isIgnored("out/deep/file")).toBe(true);
		expect(m.isIgnored("out", "folder")).toBe(false);
	});

	it("matches trailing-slash patterns only for folders and their contents", () => {
		const m = matcher(["build/"]);
		expect(m.isIgnored("build", "folder")).toBe(true);
		expect(m.isIgnored("build")).toBe(false);
		expect(m.isIgnored("x/build/file.md")).toBe(true);
	});

	it("re-includes with !, last match wins", () => {
		const m = matcher(["*.log", "!keep.log", "x/keep.log"]);
		expect(m.isIgnored("a.log")).toBe(true);
		expect(m.isIgnored("keep.log")).toBe(false);
		expect(m.isIgnored("x/keep.log")).toBe(true);
	});

	it("keeps paths inside an ignored folder ignored, like Git", () => {
		const m = matcher(["dir/", "!dir/keep.md"]);
		expect(m.isIgnored("dir/keep.md")).toBe(true);
	});

	it("is case-sensitive and normalises patterns to NFC", () => {
		const m = matcher(["Secret.md", "cafe\u0301.md"]);
		expect(m.isIgnored("Secret.md")).toBe(true);
		expect(m.isIgnored("secret.md")).toBe(false);
		expect(m.isIgnored("caf\u00e9.md")).toBe(true);
	});

	it("handles text input, comments, blanks and escapes", () => {
		const m = matcher("# comment\n\n\\#hash\r\n\\!bang\nstar\\*  \n");
		expect(m.isIgnored("comment")).toBe(false);
		expect(m.isIgnored("#hash")).toBe(true);
		expect(m.isIgnored("!bang")).toBe(true);
		expect(m.isIgnored("star*")).toBe(true);
		expect(m.isIgnored("starx")).toBe(false);
	});

	it("treats ** inside a name as *", () => {
		const m = matcher(["a**b"]);
		expect(m.isIgnored("axxb")).toBe(true);
		expect(m.isIgnored("ax/xb")).toBe(false);
	});

	it("matches emoji as one character", () => {
		const m = matcher(["?.md", "[😀-😂]x"]);
		expect(m.isIgnored("😀.md")).toBe(true);
		expect(m.isIgnored("😁x")).toBe(true);
		expect(m.isIgnored("😃x")).toBe(false);
		expect(m.isIgnored("\ud83dx")).toBe(false);
	});

	it("matches pathological patterns quickly", () => {
		const m = matcher([
			"*-*-*-*-*.tmp",
			"*a*a*a*a*a*a*a*a*a*b",
			"**/a/**/a/**/a/**/a/**/b",
		]);
		const start = Date.now();
		expect(m.isIgnored(`${"a-".repeat(120)}.md`)).toBe(false);
		expect(m.isIgnored("a".repeat(60))).toBe(false);
		expect(m.isIgnored(Array(60).fill("a").join("/"))).toBe(false);
		expect(Date.now() - start).toBeLessThan(200);
	});

	it("never ignores the root", () => {
		expect(matcher(["**"]).isIgnored("", "folder")).toBe(false);
	});
});

describe("validatePattern", () => {
	it("reports invalid patterns", () => {
		expect(validatePattern("*.md")).toBeNull();
		expect(validatePattern("# comment")).toBeNull();
		expect(validatePattern("a[bc")).toMatch(/Unclosed/);
		expect(validatePattern("!/")).toMatch(/Empty/);
		expect(() => matcher(["a[bc"])).toThrow();
	});
});

describe("defaults", () => {
	it("ignores workspace files, trash and OS junk", () => {
		const m = createIgnoreMatcher({ syncConfigDir: true });
		expect(m.isIgnored(".obsidian/workspace.json")).toBe(true);
		expect(m.isIgnored(".obsidian/workspace-mobile.json")).toBe(true);
		expect(m.isIgnored(".obsidian/app.json")).toBe(false);
		expect(m.isIgnored(".trash", "folder")).toBe(true);
		expect(m.isIgnored(".trash/old.md")).toBe(true);
		expect(m.isIgnored("x/.trash/old.md")).toBe(false);
		expect(m.isIgnored(".DS_Store")).toBe(true);
		expect(m.isIgnored("a/b/Thumbs.db")).toBe(true);
		expect(m.isIgnored("notes/a.md")).toBe(false);
	});

	it("excludes the rest of the config folder unless enabled", () => {
		const m = createIgnoreMatcher();
		expect(m.isIgnored(".obsidian", "folder")).toBe(false);
		expect(m.isIgnored(".obsidian/app.json")).toBe(true);
		expect(m.isIgnored(".obsidian/plugins/x/main.js")).toBe(true);
		expect(m.isIgnored(".obsidian/themes", "folder")).toBe(true);
		expect(m.isIgnored("notes/.obsidian/app.json")).toBe(false);
	});

	it("lets user patterns re-include config files and defaults", () => {
		const m = createIgnoreMatcher({
			userPatterns: ["!/.obsidian/snippets/", "!.DS_Store"],
		});
		expect(m.isIgnored(".obsidian/snippets/a.css")).toBe(false);
		expect(m.isIgnored(".obsidian/app.json")).toBe(true);
		expect(m.isIgnored(".DS_Store")).toBe(false);
	});

	it("uses a custom config folder", () => {
		const m = createIgnoreMatcher({ configDir: "/.config/" });
		expect(defaultIgnorePatterns(".config")[0]).toBe(
			"/.config/workspace*.json",
		);
		expect(m.isIgnored(".config/app.json")).toBe(true);
		expect(m.isIgnored(".obsidian/app.json")).toBe(false);
		expect(m.isIgnored(".config/plugins/syncwell/data.json")).toBe(true);
	});

	it("escapes glob characters in the config folder name", () => {
		const m = createIgnoreMatcher({ configDir: "[cfg]*" });
		expect(m.isIgnored("[cfg]*/app.json")).toBe(true);
		expect(m.isIgnored("c/app.json")).toBe(false);
	});
});

describe("safety rules", () => {
	const plugin = ".obsidian/plugins/syncwell";

	it("always ignores Syncwell's data and state, even with re-includes", () => {
		const m = createIgnoreMatcher({
			syncConfigDir: true,
			userPatterns: ["!**", "!data.json", `!/${plugin}/`],
		});
		expect(m.isIgnored(`${plugin}/data.json`)).toBe(true);
		expect(m.isIgnored(`${plugin}/state.json`)).toBe(true);
		expect(m.isIgnored(`${plugin}/cache`, "folder")).toBe(true);
		expect(m.isIgnored(`${plugin}/cache/x.bin`)).toBe(true);
		expect(m.isIgnored(".OBSIDIAN/Plugins/SyncWell/data.json")).toBe(true);
	});

	it("ignores Syncwell's data in any top-level config folder", () => {
		const m = createIgnoreMatcher();
		for (const dir of [".obsidian-mobile", "Other"]) {
			expect(m.isIgnored(`${dir}/plugins/syncwell/data.json`)).toBe(true);
			expect(m.isIgnored(`${dir}/plugins/syncwell/main.js`)).toBe(false);
		}
		for (const path of stateFilePaths(".obsidian-mobile/plugins/syncwell")) {
			expect(m.isIgnored(path)).toBe(true);
		}
		expect(m.isIgnored("a/b/plugins/syncwell/data.json")).toBe(false);
	});

	it("allows Syncwell's release files when the config folder syncs", () => {
		const m = createIgnoreMatcher({ syncConfigDir: true });
		expect(m.isIgnored(plugin, "folder")).toBe(false);
		expect(m.isIgnored(`${plugin}/main.js`)).toBe(false);
		expect(m.isIgnored(`${plugin}/manifest.json`)).toBe(false);
		expect(m.isIgnored(".obsidian/plugins/other/data.json")).toBe(false);
	});

	it("uses the given plugin id", () => {
		const m = createIgnoreMatcher({ syncConfigDir: true, pluginId: "sw" });
		expect(m.isIgnored(".obsidian/plugins/sw/data.json")).toBe(true);
		expect(m.isIgnored(`${plugin}/data.json`)).toBe(false);
	});
});
