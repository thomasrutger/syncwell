import { ConflictError, NotFoundError } from "../backend";
import type { KDriveClient, KDriveFile } from "./client";

/** File id of a kDrive's root directory. */
export const KDRIVE_ROOT_ID = 1;

/** A resolved kDrive file or directory. */
export interface ResolvedFile {
	id: number;
	kind: "file" | "folder";
}

function parentOf(path: string): string {
	const slash = path.lastIndexOf("/");
	return slash === -1 ? "" : path.slice(0, slash);
}

function childPath(parent: string, name: string): string {
	return parent === "" ? name : `${parent}/${name}`;
}

/**
 * Resolves drive-relative paths (`/`-separated, NFC, no leading slash, `""`
 * is the drive root) to kDrive file ids by listing parent directories, and
 * caches the results. Names are matched exactly after NFC normalisation.
 */
export class PathResolver {
	private readonly cache = new Map<string, ResolvedFile>([
		["", { id: KDRIVE_ROOT_ID, kind: "folder" }],
	]);
	/** Paths shared by several remote names that are equal after NFC. */
	private readonly ambiguous = new Set<string>();

	constructor(private readonly client: KDriveClient) {}

	/**
	 * Returns the file at `path`, or `null` if nothing exists there.
	 * @throws ConflictError if several remote names normalise to `path`.
	 */
	async resolve(path: string): Promise<ResolvedFile | null> {
		this.checkAmbiguous(path);
		const cached = this.cache.get(path);
		if (cached) {
			return cached;
		}
		const parentPath = parentOf(path);
		const parent = await this.resolve(parentPath);
		if (parent === null || parent.kind !== "folder") {
			return null;
		}
		await this.relist(parentPath, parent.id);
		this.checkAmbiguous(path);
		return this.cache.get(path) ?? null;
	}

	/**
	 * Returns the folder at `path`, creating it and any missing parents.
	 * @throws ConflictError if a file exists at `path` or one of its parents,
	 *   or the name clashes with an existing name (e.g. differing in case).
	 */
	async ensureFolder(path: string): Promise<ResolvedFile> {
		const existing = await this.resolve(path);
		if (existing) {
			return this.asFolder(path, existing);
		}
		const parentPath = parentOf(path);
		const parent = await this.ensureFolder(parentPath);
		const name = path.slice(path.lastIndexOf("/") + 1);
		let created: KDriveFile;
		try {
			created = await this.client.createDirectory(parent.id, name);
		} catch (error) {
			if (!(error instanceof ConflictError)) {
				throw error;
			}
			// Created concurrently, or clashes with a name in another case.
			await this.relist(parentPath, parent.id);
			this.checkAmbiguous(path);
			const now = this.cache.get(path);
			if (now) {
				return this.asFolder(path, now);
			}
			const clash = this.childNames(parentPath).find(
				(n) => n.toLowerCase() === name.toLowerCase(),
			);
			throw new ConflictError(
				clash === undefined
					? `Could not create folder "/${path}" on kDrive.`
					: `Could not create folder "/${path}" on kDrive: "${clash}" already exists and differs only in case.`,
				{ cause: error },
			);
		}
		const resolved: ResolvedFile = { id: created.id, kind: "folder" };
		this.cache.set(path, resolved);
		return resolved;
	}

	/** Returns the folder at `path`. @throws NotFoundError if missing. */
	async requireFolder(path: string): Promise<ResolvedFile> {
		const resolved = await this.resolve(path);
		if (resolved === null) {
			throw new NotFoundError(`Folder "/${path}" does not exist on kDrive.`);
		}
		return this.asFolder(path, resolved);
	}

	/** Caches `file` at `path` (after a create or move). */
	remember(path: string, file: ResolvedFile): void {
		this.invalidate(path);
		this.cache.set(path, file);
	}

	/** Forgets `path` and everything below it (after a move or delete). */
	invalidate(path: string): void {
		if (path === "") {
			this.clear();
			return;
		}
		const inside = (key: string) => key === path || key.startsWith(`${path}/`);
		for (const key of [...this.cache.keys()]) {
			if (inside(key)) {
				this.cache.delete(key);
			}
		}
		for (const key of [...this.ambiguous]) {
			if (inside(key)) {
				this.ambiguous.delete(key);
			}
		}
	}

	/**
	 * Replaces the cached subtree below the folder at `rootPath` with
	 * `files`, which maps drive-relative paths below it to files.
	 */
	replaceSubtree(rootPath: string, files: Map<string, ResolvedFile>): void {
		const root = this.cache.get(rootPath);
		this.invalidate(rootPath);
		if (root) {
			this.cache.set(rootPath, root);
		}
		for (const [path, file] of files) {
			this.cache.set(path, file);
		}
	}

	/** Forgets everything except the drive root. */
	clear(): void {
		const root = this.cache.get("");
		this.cache.clear();
		this.ambiguous.clear();
		if (root) {
			this.cache.set("", root);
		}
	}

	private asFolder(path: string, file: ResolvedFile): ResolvedFile {
		if (file.kind !== "folder") {
			throw new ConflictError(`"/${path}" on kDrive is a file, not a folder.`);
		}
		return file;
	}

	private checkAmbiguous(path: string): void {
		if (this.ambiguous.has(path)) {
			throw new ConflictError(
				`Several items on kDrive are named "/${path}" (differing only in Unicode normalisation).`,
			);
		}
	}

	/** Cached names of the direct children of `parentPath`. */
	private childNames(parentPath: string): string[] {
		const names: string[] = [];
		for (const key of [...this.cache.keys(), ...this.ambiguous]) {
			if (key !== parentPath && parentOf(key) === parentPath) {
				names.push(key.slice(parentPath === "" ? 0 : parentPath.length + 1));
			}
		}
		return names;
	}

	/**
	 * Lists the folder `parentId` at `parentPath`, replaces its cached
	 * children with the result and returns the (non-trashed) children.
	 */
	async relist(parentPath: string, parentId: number): Promise<KDriveFile[]> {
		const children = (await this.client.listChildren(parentId)).filter(
			(child) =>
				child.status !== "trashed" && child.status !== "trash_inherited",
		);
		const fresh = new Map<string, ResolvedFile>();
		const ambiguous = new Set<string>();
		for (const child of children) {
			const path = childPath(parentPath, child.name.normalize("NFC"));
			if (fresh.has(path)) {
				ambiguous.add(path);
			}
			fresh.set(path, {
				id: child.id,
				kind: child.type === "dir" ? "folder" : "file",
			});
		}
		// Drop children that disappeared or changed, with their subtrees.
		for (const name of this.childNames(parentPath)) {
			const path = childPath(parentPath, name);
			const old = this.cache.get(path);
			const now = fresh.get(path);
			if (
				!old ||
				!now ||
				ambiguous.has(path) ||
				old.id !== now.id ||
				old.kind !== now.kind
			) {
				this.invalidate(path);
			}
		}
		for (const [path, file] of fresh) {
			if (ambiguous.has(path)) {
				this.ambiguous.add(path);
			} else {
				this.cache.set(path, file);
			}
		}
		return children;
	}
}
