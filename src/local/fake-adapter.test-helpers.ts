import type { ListedFiles, Stat } from "obsidian";
import type { VaultAdapter } from "./vault-backend";

type Node =
	| { type: "folder"; mtime: number }
	| { type: "file"; mtime: number; data: ArrayBuffer };

/** A tiny case-sensitive in-memory `DataAdapter`; the root is `/`. */
export class FakeAdapter implements VaultAdapter {
	nodes = new Map<string, Node>();
	systemTrashWorks = true;
	systemTrash: string[] = [];
	now = 5000;

	private key(path: string): string {
		return path === "/" ? "" : path;
	}

	private parent(path: string): string {
		const i = path.lastIndexOf("/");
		return i === -1 ? "" : path.slice(0, i);
	}

	file(path: string, text: string, mtime = 1000): void {
		this.nodes.set(path, {
			type: "file",
			mtime,
			data: new TextEncoder().encode(text).buffer as ArrayBuffer,
		});
	}

	folder(path: string): void {
		this.nodes.set(path, { type: "folder", mtime: 0 });
	}

	async exists(path: string, sensitive?: boolean): Promise<boolean> {
		if (sensitive) {
			return this.nodes.has(path);
		}
		const lower = path.toLowerCase();
		return [...this.nodes.keys()].some((k) => k.toLowerCase() === lower);
	}

	async stat(path: string): Promise<Stat | null> {
		const node = this.nodes.get(this.key(path));
		if (!node) {
			return null;
		}
		const size = node.type === "file" ? node.data.byteLength : 0;
		return { type: node.type, ctime: 0, mtime: node.mtime, size };
	}

	async list(path: string): Promise<ListedFiles> {
		const folder = this.key(path);
		if (folder !== "" && this.nodes.get(folder)?.type !== "folder") {
			throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		}
		const result: ListedFiles = { files: [], folders: [] };
		for (const [p, node] of this.nodes) {
			if (this.parent(p) === folder) {
				(node.type === "file" ? result.files : result.folders).push(p);
			}
		}
		return result;
	}

	async readBinary(path: string): Promise<ArrayBuffer> {
		const node = this.nodes.get(path);
		if (node?.type !== "file") {
			throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		}
		return node.data;
	}

	async writeBinary(
		path: string,
		data: ArrayBuffer,
		options?: { mtime?: number },
	): Promise<void> {
		// Simulates a file system that stores whole seconds.
		const mtime = Math.floor((options?.mtime ?? this.now) / 1000) * 1000;
		this.nodes.set(path, { type: "file", mtime, data });
	}

	async mkdir(path: string): Promise<void> {
		this.folder(path);
	}

	async rename(from: string, to: string): Promise<void> {
		for (const [p, node] of [...this.nodes]) {
			if (p === from || p.startsWith(`${from}/`)) {
				this.nodes.delete(p);
				this.nodes.set(to + p.slice(from.length), node);
			}
		}
	}

	async trashSystem(path: string): Promise<boolean> {
		if (!this.systemTrashWorks) {
			return false;
		}
		this.systemTrash.push(path);
		await this.remove(path);
		return true;
	}

	async trashLocal(path: string): Promise<void> {
		if (!this.nodes.has(".trash")) {
			this.folder(".trash");
		}
		const name = path.slice(path.lastIndexOf("/") + 1);
		await this.rename(path, `.trash/${name}`);
	}

	private async remove(path: string): Promise<void> {
		for (const p of [...this.nodes.keys()]) {
			if (p === path || p.startsWith(`${path}/`)) {
				this.nodes.delete(p);
			}
		}
	}
}
