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
 * Paths are normalised vault-relative paths (see `normalisePath` in
 * `../backends/backend`). Like those paths, patterns are case-sensitive,
 * except for the built-in safety rules, which also match other spellings so
 * they hold on case-insensitive storage.
 */

import type { EntryKind } from "../backends/backend";
import { normalisePath } from "../backends/backend";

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

	const pluginFolder = `${configDir}/plugins/${pluginId}/`.toLowerCase();
	const isSafetyIgnored = (path: string): boolean => {
		const key = path.toLowerCase();
		return (
			key.startsWith(pluginFolder) &&
			!PLUGIN_RELEASE_FILES.includes(key.slice(pluginFolder.length))
		);
	};

	const matchRules = (path: string, isFolder: boolean): boolean => {
		let ignored = false;
		for (const rule of rules) {
			if ((isFolder || !rule.folderOnly) && rule.regex.test(path)) {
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

interface Rule {
	regex: RegExp;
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
	pattern = pattern.replace(/^\/+/, "");
	if (pattern === "") {
		throw new Error(`Empty pattern: ${line}`);
	}
	const body = globToRegex(pattern);
	const prefix = anchored ? "" : "(?:.*/)?";
	return { regex: new RegExp(`^${prefix}${body}$`), negated, folderOnly };
}

function globToRegex(glob: string): string {
	let out = "";
	let i = 0;
	while (i < glob.length) {
		const c = glob[i] as string;
		if (c === "*" && glob[i + 1] === "*") {
			const atStart = i === 0 || glob[i - 1] === "/";
			const atEnd = i + 2 === glob.length || glob[i + 2] === "/";
			if (atStart && atEnd) {
				if (i + 2 === glob.length) {
					// `a/**` (everything inside) or a bare `**` (everything).
					out += i === 0 ? ".*" : ".+";
				} else {
					// `**/`: zero or more folders.
					out += "(?:.*/)?";
					i++;
				}
				i += 2;
				continue;
			}
		}
		if (c === "*") {
			out += "[^/]*";
			while (glob[i + 1] === "*") i++;
		} else if (c === "?") {
			out += "[^/]";
		} else if (c === "[") {
			const end = findClassEnd(glob, i);
			if (end === -1) {
				throw new Error(`Unclosed "[" in pattern: ${glob}`);
			}
			out += classToRegex(glob.slice(i + 1, end));
			i = end;
		} else if (c === "\\") {
			i++;
			if (i === glob.length) {
				throw new Error(`Trailing "\\" in pattern: ${glob}`);
			}
			out += escapeRegex(glob[i] as string);
		} else {
			out += escapeRegex(c);
		}
		i++;
	}
	return out;
}

function findClassEnd(glob: string, start: number): number {
	let i = start + 1;
	if (glob[i] === "!" || glob[i] === "^") i++;
	if (glob[i] === "]") i++;
	for (; i < glob.length; i++) {
		if (glob[i] === "\\") i++;
		else if (glob[i] === "]") return i;
	}
	return -1;
}

function classToRegex(body: string): string {
	let negated = false;
	if (body.startsWith("!") || body.startsWith("^")) {
		negated = true;
		body = body.slice(1);
	}
	let out = "";
	for (let i = 0; i < body.length; i++) {
		const c = body[i] as string;
		if (c === "\\" && i + 1 < body.length) {
			out += escapeRegex(body[++i] as string);
		} else {
			out += c === "-" ? "-" : escapeRegex(c);
		}
	}
	// A class never matches `/`.
	return negated ? `[^/${out}]` : `(?!/)[${out}]`;
}

function escapeRegex(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}
