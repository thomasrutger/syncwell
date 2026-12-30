/**
 * Ignore rules: decides which vault paths are never synced.
 *
 * Patterns follow `.gitignore` syntax:
 * - blank lines and lines starting with `#` are skipped; `\#` and `\!`
 *   escape a leading `#` or `!`; `\` escapes any character;
 * - `*` matches anything except `/`, `?` matches one character except `/`,
 *   `[abc]`, `[a-z]` and `[!abc]` match one character from a set;
 * - `**` matches across folders: a leading `**` followed by `/` matches
 *   at any depth, a trailing `/` followed by `**` matches everything inside,
 *   and `/`, `**`, `/` in the middle matches zero or more folders;
 * - a trailing `/` only matches folders;
 * - a pattern containing a `/` (other than a trailing one) is relative to the
 *   vault root; otherwise it matches the name at any depth;
 * - a leading `!` re-includes what an earlier pattern ignored. The last
 *   matching pattern wins. As in Git, a path inside an ignored folder stays
 *   ignored, so the engine can skip ignored folders entirely.
 *
 * Characters are Unicode code points, so `?` matches one emoji. Matching
 * runs in polynomial time for any pattern (no backtracking regexes).
 *
 * Paths are normalised vault-relative paths (see `normalisePath` in
 * `../backends/backend`). Like those paths, patterns are case-sensitive.
 *
 * Safety rules come first and cannot be re-included: everything in
 * `<any top-level folder>/plugins/<pluginId>/` and
 * `<configDir>/plugins/<pluginId>/` (Syncwell's `data.json` with the API
 * token, the sync state from `./state`, ...) is ignored, except the release
 * files `main.js`, `manifest.json` and `styles.css`. Any top-level folder is
 * covered because devices can use different config folders in one vault
 * (e.g. `.obsidian-mobile`). These rules ignore case, so they also hold on
 * case-insensitive storage.
 */

import type { EntryKind } from "../backends/backend";
import { baseName, normalisePath } from "../backends/backend";
import { stateFilePaths } from "./state";

/** Options for {@link createIgnoreMatcher}. */
export interface IgnoreOptions {
	/** Obsidian's config folder (`app.vault.configDir`). Default `.obsidian`. */
	configDir?: string;
	/** Syncwell's plugin id, i.e. its folder name in `plugins/`. */
	pluginId?: string;
	/**
	 * Whether to sync the rest of the config folder (settings, plugins,
	 * themes). Default `false`. Workspace files and Syncwell's own data are
	 * never synced either way.
	 */
	syncConfigDir?: boolean;
	/**
	 * User patterns, applied after the defaults (so `!pattern` can re-include
	 * a default), as an array or as text with one pattern per line.
	 */
	userPatterns?: readonly string[] | string;
}

/** Decides whether a path is ignored. */
export interface IgnoreMatcher {
	/**
	 * Returns whether a normalised vault-relative path is ignored. `kind`
	 * matters for folder-only patterns (trailing `/`); default `"file"`. The
	 * root `""` is never ignored.
	 */
	isIgnored(path: string, kind?: EntryKind): boolean;
}

/** Default plugin id, matching `manifest.json`. */
export const DEFAULT_PLUGIN_ID = "syncwell";

/** Default Obsidian config folder. */
export const DEFAULT_CONFIG_DIR = ".obsidian";

/** Files in Syncwell's plugin folder that hold code, not data or secrets. */
const PLUGIN_RELEASE_FILES = ["main.js", "manifest.json", "styles.css"];

/** Sync state files in Syncwell's plugin folder (lower case). */
const STATE_FILE_NAMES = stateFilePaths("x").map((p) =>
	baseName(p).toLowerCase(),
);

/**
 * The default patterns (overridable by user patterns), for display in the
 * settings. Excluding the rest of the config folder is added separately, see
 * {@link IgnoreOptions.syncConfigDir}.
 */
export function defaultIgnorePatterns(
	configDir: string = DEFAULT_CONFIG_DIR,
): string[] {
	const dir = escapeGlob(normaliseConfigDir(configDir));
	return [`/${dir}/workspace*.json`, "/.trash/", ".DS_Store", "Thumbs.db"];
}

/** Splits settings text into patterns, one per line. */
export function parsePatterns(text: string): string[] {
	return text.split(/\r?\n/);
}

/**
 * Checks a single pattern. Returns an error message, or `null` if the
 * pattern is valid (blank lines and comments are valid).
 */
export function validatePattern(pattern: string): string | null {
	try {
		compileRule(pattern);
		return null;
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
}

/**
 * Creates a matcher from the built-in rules and the user's patterns.
 * @throws Error if a user pattern is invalid (see {@link validatePattern}).
 */
export function createIgnoreMatcher(
	options: IgnoreOptions = {},
): IgnoreMatcher {
	const configDir = normaliseConfigDir(options.configDir ?? DEFAULT_CONFIG_DIR);
	const pluginId = normalisePath(options.pluginId ?? DEFAULT_PLUGIN_ID);
	if (pluginId === "" || pluginId.includes("/")) {
		throw new Error(`Invalid plugin id: ${options.pluginId}`);
	}
	const userPatterns =
		typeof options.userPatterns === "string"
			? parsePatterns(options.userPatterns)
			: (options.userPatterns ?? []);

	const patterns = [
		...(options.syncConfigDir ? [] : [`/${escapeGlob(configDir)}/*`]),
		...defaultIgnorePatterns(configDir),
		...userPatterns,
	];
	const rules = patterns.map(compileRule).filter((r): r is Rule => r !== null);

	const pluginDir = `${configDir}/plugins/${pluginId}/`.toLowerCase();
	const pluginKey = pluginId.toLowerCase();
	const isSafetyIgnored = (path: string): boolean => {
		const key = path.toLowerCase();
		const segments = key.split("/");
		let rest: string | undefined;
		if (segments[1] === "plugins" && segments[2] === pluginKey) {
			rest = segments.slice(3).join("/");
		} else if (key.startsWith(pluginDir)) {
			rest = key.slice(pluginDir.length);
		}
		return (
			rest !== undefined &&
			rest !== "" &&
			(STATE_FILE_NAMES.includes(rest) || !PLUGIN_RELEASE_FILES.includes(rest))
		);
	};

	const matchRules = (path: string, isFolder: boolean): boolean => {
		const names = path.split("/").map((name) => Array.from(name));
		let ignored = false;
		for (const rule of rules) {
			if (
				(isFolder || !rule.folderOnly) &&
				matchSegments(rule.segments, names)
			) {
				ignored = !rule.negated;
			}
		}
		return ignored;
	};

	const folderCache = new Map<string, boolean>();
	const isFolderIgnored = (folder: string): boolean => {
		let ignored = folderCache.get(folder);
		if (ignored === undefined) {
			const i = folder.lastIndexOf("/");
			ignored =
				(i !== -1 && isFolderIgnored(folder.slice(0, i))) ||
				matchRules(folder, true);
			folderCache.set(folder, ignored);
		}
		return ignored;
	};

	return {
		isIgnored(path: string, kind: EntryKind = "file"): boolean {
			if (path === "") {
				return false;
			}
			if (isSafetyIgnored(path)) {
				return true;
			}
			if (kind === "folder") {
				return isFolderIgnored(path);
			}
			const i = path.lastIndexOf("/");
			return (
				(i !== -1 && isFolderIgnored(path.slice(0, i))) ||
				matchRules(path, false)
			);
		},
	};
}

/** One element of a compiled name pattern; each matches one character. */
type Token =
	| { type: "char"; char: string }
	| { type: "any" }
	| { type: "star" }
	| { type: "class"; negated: boolean; ranges: [number, number][] };

/** A name pattern, or `**` (zero or more folders). */
type Segment = Token[] | "**";

interface Rule {
	segments: Segment[];
	negated: boolean;
	folderOnly: boolean;
}

function normaliseConfigDir(configDir: string): string {
	const dir = normalisePath(configDir);
	if (dir === "") {
		throw new Error(`Invalid config folder: ${configDir}`);
	}
	return dir;
}

function escapeGlob(text: string): string {
	return text.replace(/[\\*?[!#]/g, "\\$&");
}

/** Compiles one pattern line, or returns `null` for blank lines/comments. */
function compileRule(line: string): Rule | null {
	let pattern = line.normalize("NFC").replace(/(?<!\\)\s+$/, "");
	if (pattern === "" || pattern.startsWith("#")) {
		return null;
	}
	const negated = pattern.startsWith("!");
	if (negated) {
		pattern = pattern.slice(1);
	}
	const folderOnly = pattern.endsWith("/") && !pattern.endsWith("\\/");
	pattern = pattern.replace(/\/+$/, "");
	const anchored = pattern.includes("/");
	const segments = splitSegments(Array.from(pattern));
	if (segments.length === 0) {
		throw new Error(`Empty pattern: ${line}`);
	}
	if (segments.length > 1 && segments[segments.length - 1] === "**") {
		// `a/**` matches everything inside `a`, but not `a` itself.
		segments.splice(-1, 1, [{ type: "star" }], "**");
	}
	if (!anchored) {
		segments.unshift("**");
	}
	return {
		segments: segments.filter((s, i) => s !== "**" || segments[i - 1] !== "**"),
		negated,
		folderOnly,
	};
}

/** Tokenises a pattern (as code points) and splits it at `/`. */
function splitSegments(chars: string[]): Segment[] {
	const segments: Segment[] = [];
	let tokens: Token[] = [];
	let doubleStar = false;
	const endSegment = () => {
		if (doubleStar && tokens.length === 1) {
			segments.push("**");
		} else if (tokens.length > 0) {
			segments.push(tokens);
		}
		tokens = [];
		doubleStar = false;
	};
	for (let i = 0; i < chars.length; i++) {
		const c = chars[i] as string;
		if (c === "/") {
			endSegment();
		} else if (c === "*") {
			let run = 1;
			while (chars[i + 1] === "*") {
				i++;
				run++;
			}
			doubleStar = run >= 2 && tokens.length === 0;
			tokens.push({ type: "star" });
			if (doubleStar && chars[i + 1] !== undefined && chars[i + 1] !== "/") {
				doubleStar = false;
			}
		} else if (c === "?") {
			tokens.push({ type: "any" });
		} else if (c === "[") {
			const end = findClassEnd(chars, i);
			if (end === -1) {
				throw new Error(`Unclosed "[" in pattern: ${chars.join("")}`);
			}
			tokens.push(parseClass(chars.slice(i + 1, end)));
			i = end;
		} else if (c === "\\") {
			i++;
			if (i === chars.length) {
				throw new Error(`Trailing "\\" in pattern: ${chars.join("")}`);
			}
			tokens.push({ type: "char", char: chars[i] as string });
		} else {
			tokens.push({ type: "char", char: c });
		}
	}
	endSegment();
	return segments;
}

function findClassEnd(chars: string[], start: number): number {
	let i = start + 1;
	if (chars[i] === "!" || chars[i] === "^") i++;
	if (chars[i] === "]") i++;
	for (; i < chars.length; i++) {
		if (chars[i] === "\\") i++;
		else if (chars[i] === "]") return i;
	}
	return -1;
}

function parseClass(body: string[]): Token {
	const negated = body[0] === "!" || body[0] === "^";
	const codes: (number | "-")[] = [];
	for (let i = negated ? 1 : 0; i < body.length; i++) {
		let c = body[i] as string;
		if (c === "\\" && i + 1 < body.length) {
			c = body[++i] as string;
		} else if (c === "-") {
			codes.push("-");
			continue;
		}
		codes.push(c.codePointAt(0) as number);
	}
	const ranges: [number, number][] = [];
	for (let i = 0; i < codes.length; i++) {
		const from = codes[i] as number | "-";
		const to = codes[i + 2];
		const lo = from === "-" ? 45 : from;
		if (codes[i + 1] === "-" && to !== undefined) {
			ranges.push([lo, to === "-" ? 45 : to]);
			i += 2;
		} else {
			ranges.push([lo, lo]);
		}
	}
	return { type: "class", negated, ranges };
}

/**
 * Matches path names against segments, `**` matching zero or more names.
 * Uses the linear-space wildcard algorithm (retry from the last `**` only),
 * so matching takes at most O(patterns × names) name comparisons.
 */
function matchSegments(segments: Segment[], names: string[][]): boolean {
	return wildcardMatch(
		segments,
		names,
		(s) => s === "**",
		(s, name) => s !== "**" && matchName(s, name),
	);
}

/** Matches one name (as code points); `*` matches any run of characters. */
function matchName(tokens: Token[], name: string[]): boolean {
	return wildcardMatch(
		tokens,
		name,
		(t) => t.type === "star",
		(t, c) => matchChar(t, c),
	);
}

function matchChar(token: Token, char: string): boolean {
	switch (token.type) {
		case "char":
			return token.char === char;
		case "any":
			return true;
		case "class": {
			const code = char.codePointAt(0) as number;
			const inClass = token.ranges.some(([lo, hi]) => lo <= code && code <= hi);
			return inClass !== token.negated;
		}
		default:
			return false;
	}
}

/**
 * Classic iterative wildcard matching: on a mismatch, resume after the last
 * star with one more item consumed by it. Runs in O(pattern × input) steps,
 * never exponential.
 */
function wildcardMatch<P, T>(
	pattern: P[],
	input: T[],
	isStar: (p: P) => boolean,
	matchOne: (p: P, item: T) => boolean,
): boolean {
	let p = 0;
	let i = 0;
	let starP = -1;
	let starI = 0;
	while (i < input.length) {
		const current = pattern[p];
		if (current !== undefined && isStar(current)) {
			starP = p++;
			starI = i;
		} else if (current !== undefined && matchOne(current, input[i] as T)) {
			p++;
			i++;
		} else if (starP !== -1) {
			p = starP + 1;
			i = ++starI;
		} else {
			return false;
		}
	}
	while (p < pattern.length && isStar(pattern[p] as P)) {
		p++;
	}
	return p === pattern.length;
}
