/**
 * Conflict handling: keep both versions.
 *
 * {@link createConflictResolver} returns the {@link ConflictResolver} the
 * executor uses for `conflict` actions. Nothing is ever overwritten or
 * deleted before the version it would replace is saved elsewhere:
 *
 * - Two files (`both-changed`, `first-sync`): both are read; if the bytes
 *   are equal they are just linked. Otherwise the `copySide` version is
 *   written as a conflict copy on both sides (create-only), and only then
 *   is the other version written over the `copySide` original, guarded by
 *   the snapshot taken when it was read.
 * - `kind-mismatch` (a file on `copySide`, a folder on the other side) and
 *   `name-collision` (the `copySide` entry cannot be created on the other
 *   side under its name): the `copySide` entry is renamed to a conflict
 *   name, which frees the original name; a file is then copied to the
 *   other side (create-only). A renamed folder is created and synced by the
 *   next sync.
 *
 * Conflict copies are named `<stem>.conflict-<device>-<YYYY-MM-DD><ext>`
 * (e.g. `note.conflict-Mac-2026-12-30.md`), with a `-2`, `-3`, ... suffix
 * when the name already exists on either side, compared case-insensitively.
 * Every read is checked against a stat before and after it, so a file
 * edited meanwhile is never recorded as synced; such a change and any
 * failed step make the action fail and the next sync plan it again from
 * fresh listings. An interrupted resolution can leave an extra conflict
 * copy, never lose a version.
 */

import {
	type Backend,
	baseName,
	ConflictError,
	type Entry,
	matchesExpected,
	NotFoundError,
	normalisePath,
	parentPath,
	pathKey,
} from "../backends/backend";
import { sanitiseDeviceName } from "../settings";
import type {
	ConflictContext,
	ConflictResolution,
	ConflictResolver,
	StateUpdate,
} from "./execute";
import type { ConflictAction, Side } from "./plan";
import { type SyncedFile, snapshotOf } from "./state";

/** Options for {@link createConflictResolver}. */
export interface ConflictResolverOptions {
	/** This device's name (settings `deviceName`); sanitised again here. */
	deviceName: string;
	/** Clock for the date in conflict copy names. Default `Date.now`. */
	now?: () => number;
}

/** Creates the keep-both {@link ConflictResolver}. */
export function createConflictResolver(
	options: ConflictResolverOptions,
): ConflictResolver {
	const device = sanitiseDeviceName(options.deviceName) || "device";
	const now = options.now ?? Date.now;
	return {
		resolve: (action, context) =>
			new Resolution(action, context, device, localDate(now())).run(),
	};
}

/** Longest file or folder name, in UTF-8 bytes, most storage accepts. */
export const MAX_NAME_BYTES = 255;

/**
 * The conflict copy name for `name` (a file or folder name, not a path),
 * e.g. `note.md` -> `note.conflict-Mac-2026-12-30.md`. Folders and names
 * without an extension get the suffix at the end. `n > 1` adds `-<n>`.
 * The stem is shortened, never splitting a character, so the name fits in
 * {@link MAX_NAME_BYTES} UTF-8 bytes.
 */
export function conflictCopyName(
	name: string,
	device: string,
	date: string,
	kind: "file" | "folder" = "file",
	n = 1,
): string {
	const dot = kind === "file" ? name.lastIndexOf(".") : -1;
	let [stem, ext] =
		dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
	const tag = `.conflict-${device}-${date}${n > 1 ? `-${n}` : ""}`;
	if (utf8Length(tag + ext) >= MAX_NAME_BYTES) {
		// An absurdly long extension: shorten it with the stem instead.
		[stem, ext] = [name, ""];
	}
	let room = MAX_NAME_BYTES - utf8Length(tag + ext);
	let kept = "";
	for (const char of stem) {
		room -= utf8Length(char);
		if (room < 0) break;
		kept += char;
	}
	return `${kept}${tag}${ext}`;
}

function utf8Length(text: string): number {
	return new TextEncoder().encode(text).byteLength;
}

/** `YYYY-MM-DD` in local time. */
function localDate(ms: number): string {
	const d = new Date(ms);
	const pad = (v: number) => String(v).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function otherSide(side: Side): Side {
	return side === "local" ? "remote" : "local";
}

function childPath(parent: string, name: string): string {
	return parent === "" ? name : `${parent}/${name}`;
}

function equalBytes(a: ArrayBuffer, b: ArrayBuffer): boolean {
	if (a.byteLength !== b.byteLength) return false;
	const x = new Uint8Array(a);
	const y = new Uint8Array(b);
	for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
	return true;
}

/** A file's content with the stat it was read under. */
interface ReadFile {
	entry: Entry;
	data: ArrayBuffer;
}

class Resolution {
	private readonly backends: Record<Side, Backend>;

	constructor(
		private readonly action: ConflictAction,
		private readonly context: ConflictContext,
		private readonly device: string,
		private readonly date: string,
	) {
		this.backends = { local: context.local, remote: context.remote };
	}

	async run(): Promise<ConflictResolution> {
		const { action } = this;
		const copySide = action.copySide;
		const source = action[copySide];
		if (!source) {
			return { resolved: false, reason: "the conflicting entry is missing" };
		}
		if (normalisePath(source.path) !== source.path) {
			// Another name normalises to the same path; this one cannot be
			// addressed through the backend.
			return {
				resolved: false,
				reason: `${source.path} has the same name as another entry after Unicode normalisation; rename one of them`,
			};
		}
		if (
			action.reason === "kind-mismatch" ||
			action.reason === "name-collision"
		) {
			return this.moveAside(copySide, source);
		}
		const other = action[otherSide(copySide)];
		if (source.kind !== "file" || other?.kind !== "file") {
			return { resolved: false, reason: "unexpected conflict entries" };
		}
		return this.keepBoth(copySide, source, other);
	}

	/** Two files: link equal bytes, else save `copySide` as a copy. */
	private async keepBoth(
		copySide: Side,
		source: Entry,
		target: Entry,
	): Promise<ConflictResolution> {
		const otherSideName = otherSide(copySide);
		const copy = await this.readFile(copySide, source.path);
		const kept = await this.readFile(otherSideName, target.path);
		const { path } = this.action;
		if (equalBytes(copy.data, kept.data)) {
			return {
				resolved: true,
				updates: [this.record(path, copySide, copy.entry, kept.entry)],
			};
		}
		const slot = await this.copyTarget(parentPath(path), baseName(path), copy);
		const copyPath = slot.path;
		// Reuse a copy an earlier, interrupted attempt already wrote.
		const copyHere =
			slot.reuse[copySide] ??
			(await this.write(copySide, copyPath, copy, null));
		const copyThere =
			slot.reuse[otherSideName] ??
			(await this.write(otherSideName, copyPath, copy, null));
		// The copy exists on both sides; only now replace the original.
		const replaced = await this.write(
			copySide,
			copy.entry.path,
			kept,
			copy.entry,
		);
		return {
			resolved: true,
			updates: [
				this.record(copyPath, copySide, copyHere, copyThere),
				this.record(path, copySide, replaced, kept.entry),
			],
			copies: [copyPath],
		};
	}

	/**
	 * Renames the `copySide` entry to a conflict name, freeing its name for
	 * the other side, and copies a file to the other side.
	 */
	private async moveAside(
		copySide: Side,
		source: Entry,
	): Promise<ConflictResolution> {
		const backend = this.backends[copySide];
		const current = await backend.stat(source.path);
		if (!current || current.kind !== source.kind) {
			throw new ConflictError(`${source.path} changed since it was listed`);
		}
		const copyPath = await this.uniqueName(
			parentPath(source.path),
			baseName(source.path),
			source.kind,
		);
		const updates: StateUpdate[] = [];
		if (this.context.state.get(source.path)) {
			updates.push({ type: "delete", path: source.path });
		}
		if (source.kind === "folder") {
			await backend.rename(source.path, copyPath);
			return { resolved: true, updates, copies: [copyPath] };
		}
		await backend.rename(source.path, copyPath, {
			expected: snapshotOf(current),
		});
		const copy = await this.readFile(copySide, copyPath);
		const there = await this.write(otherSide(copySide), copyPath, copy, null);
		updates.push(this.record(copyPath, copySide, copy.entry, there));
		return { resolved: true, updates, copies: [copyPath] };
	}

	/**
	 * Reads a file, checking with a stat before and after that it did not
	 * change meanwhile.
	 */
	private async readFile(side: Side, path: string): Promise<ReadFile> {
		const backend = this.backends[side];
		const entry = await backend.stat(path);
		if (entry?.kind !== "file") {
			throw new ConflictError(`${path} changed since it was listed`);
		}
		const data = await backend.read(path);
		const after = await backend.stat(path);
		if (
			data.byteLength !== entry.size ||
			!matchesExpected(after, snapshotOf(entry))
		) {
			throw new ConflictError(`${path} changed while it was being read`);
		}
		return { entry, data };
	}

	/**
	 * Writes `file` to `path`: create-only when `over` is `null`, else only
	 * over that exact file. Then checks the result like the executor does.
	 */
	private async write(
		side: Side,
		path: string,
		file: ReadFile,
		over: Entry | null,
	): Promise<Entry> {
		const backend = this.backends[side];
		const written = await backend.write(path, file.data, {
			mtime: file.entry.mtime,
			expected: over ? snapshotOf(over) : null,
		});
		let ok = written.size === file.data.byteLength;
		if (ok && side === "local") {
			ok = matchesExpected(await backend.stat(path), snapshotOf(written));
		}
		if (!ok) {
			throw new ConflictError(`${path} changed while it was being written`);
		}
		return written;
	}

	/** State record for `path` from the entries on `copySide` and the other. */
	private record(
		path: string,
		copySide: Side,
		here: Entry,
		there: Entry,
	): StateUpdate {
		const [local, remote] =
			copySide === "local" ? [here, there] : [there, here];
		const file: SyncedFile = {
			local: snapshotOf(local),
			remote: snapshotOf(remote),
		};
		return { type: "set", path, file };
	}

	/** Entries in `parent` on each side, by {@link pathKey}. */
	private async listParent(
		parent: string,
	): Promise<Record<Side, Map<string, Entry>>> {
		const result: Record<Side, Map<string, Entry>> = {
			local: new Map(),
			remote: new Map(),
		};
		for (const side of ["local", "remote"] as const) {
			let entries: Entry[];
			try {
				entries = await this.backends[side].list(parent);
			} catch (error) {
				if (error instanceof NotFoundError) continue;
				throw error;
			}
			for (const entry of entries) result[side].set(pathKey(entry.path), entry);
		}
		return result;
	}

	/**
	 * A conflict copy path in `parent` whose name exists on neither side,
	 * compared case-insensitively.
	 */
	private async uniqueName(
		parent: string,
		name: string,
		kind: "file" | "folder",
	): Promise<string> {
		const listed = await this.listParent(parent);
		for (let n = 1; ; n++) {
			const path = childPath(
				parent,
				conflictCopyName(name, this.device, this.date, kind, n),
			);
			const key = pathKey(path);
			if (
				!listed.local.has(key) &&
				!listed.remote.has(key) &&
				!this.context.state.get(path)
			) {
				return path;
			}
		}
	}

	/**
	 * Where to keep `copy`: the first of this device's conflict copy names
	 * for today (`-2`, `-3`, ...) that either holds exactly these bytes on
	 * every side where it exists (left by an interrupted attempt; `reuse`
	 * then has those entries), or exists on neither side.
	 */
	private async copyTarget(
		parent: string,
		name: string,
		copy: ReadFile,
	): Promise<{ path: string; reuse: Record<Side, Entry | null> }> {
		const listed = await this.listParent(parent);
		for (let n = 1; ; n++) {
			const path = childPath(
				parent,
				conflictCopyName(name, this.device, this.date, "file", n),
			);
			const key = pathKey(path);
			const found = {
				local: listed.local.get(key) ?? null,
				remote: listed.remote.get(key) ?? null,
			};
			if (!found.local && !found.remote) {
				if (!this.context.state.get(path)) {
					return { path, reuse: found };
				}
			} else if (await this.holdsCopy(path, found, copy)) {
				return { path, reuse: found };
			}
		}
	}

	/** Whether every entry found at `path` is a file with `copy`'s bytes. */
	private async holdsCopy(
		path: string,
		found: Record<Side, Entry | null>,
		copy: ReadFile,
	): Promise<boolean> {
		for (const side of ["local", "remote"] as const) {
			const entry = found[side];
			if (!entry) continue;
			if (
				entry.kind !== "file" ||
				entry.path !== path ||
				entry.size !== copy.data.byteLength
			) {
				return false;
			}
			const existing = await this.readFile(side, path);
			if (!equalBytes(existing.data, copy.data)) return false;
			found[side] = existing.entry;
		}
		return true;
	}
}
