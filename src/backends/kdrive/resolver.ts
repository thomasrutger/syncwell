import { ConflictError, NotFoundError } from "../backend";
import type { KDriveClient, KDriveFile } from "./client";

/** File id of a kDrive's root directory. */
export const KDRIVE_ROOT_ID = 1;

/** A resolved kDrive file or directory. */
export interface ResolvedFile {
	id: number;
	kind: "file" | "folder";
}

/**
 * Resolves drive-relative paths (`/`-separated, no leading slash, `""` is
 * the drive root) to kDrive file ids by listing parent directories, and
 * caches the results. Names are matched exactly.
 */
export class PathResolver {
	private readonly cache = new Map<string, ResolvedFile>([
		["", { id: KDRIVE_ROOT_ID, kind: "folder" }],
	]);

	constructor(private readonly client: KDriveClient) {}

	/** Returns the file at `path`, or `null` if nothing exists there. */
	async resolve(path: string): Promise<ResolvedFile | null> {
		const cached = this.cache.get(path);
		if (cached) {
			return cached;
		}
		const slash = path.lastIndexOf("/");
		const parentPath = slash === -1 ? "" : path.slice(0, slash);
		const parent = await this.resolve(parentPath);
		if (parent === null || parent.kind !== "folder") {
			return null;
		}
		this.cacheChildren(parentPath, await this.client.listChildren(parent.id));
		return this.cache.get(path) ?? null;
	}

	/**
	 * Returns the folder at `path`, creating it and any missing parents.
	 * @throws ConflictError if a file exists at `path` or one of its parents.
	 */
	async ensureFolder(path: string): Promise<ResolvedFile> {
		const existing = await this.resolve(path);
		if (existing) {
			if (existing.kind !== "folder") {
				throw new ConflictError(
					`"/${path}" on kDrive is a file, not a folder.`,
				);
			}
			return existing;
		}
		const slash = path.lastIndexOf("/");
		const parent = await this.ensureFolder(
			slash === -1 ? "" : path.slice(0, slash),
		);
		const created = await this.client.createDirectory(
			parent.id,
			path.slice(slash + 1),
		);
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
		if (resolved.kind !== "folder") {
			throw new ConflictError(`"/${path}" on kDrive is a file, not a folder.`);
		}
		return resolved;
	}

	/** Forgets `path` and everything below it (after a move or delete). */
	invalidate(path: string): void {
		if (path === "") {
			this.clear();
			return;
		}
		for (const key of [...this.cache.keys()]) {
			if (key === path || key.startsWith(`${path}/`)) {
				this.cache.delete(key);
			}
		}
	}

	/** Forgets everything except the drive root. */
	clear(): void {
		const root = this.cache.get("");
		this.cache.clear();
		if (root) {
			this.cache.set("", root);
		}
	}

	private cacheChildren(parentPath: string, children: KDriveFile[]): void {
		for (const child of children) {
			const name = child.name.normalize("NFC");
			const path = parentPath === "" ? name : `${parentPath}/${name}`;
			this.cache.set(path, {
				id: child.id,
				kind: child.type === "dir" ? "folder" : "file",
			});
		}
	}
}
