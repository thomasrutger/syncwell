import type {
	HttpRequest,
	HttpResponse,
	KDriveActivity,
	KDriveFile,
} from "./client";

/** Drive id served by {@link FakeKDrive}. */
export const FAKE_DRIVE_ID = "42";
/** Token {@link FakeKDrive} accepts. */
export const FAKE_TOKEN = "secret";
const DOWNLOAD_HOST = "https://download.example";

interface Node {
	id: number;
	name: string;
	type: "dir" | "file";
	parent: number;
	trashed: boolean;
	content: Uint8Array;
	lastModifiedAt: number;
	/** Bumped on every content change; part of the ETag. */
	version: number;
}

export interface FakeKDriveOptions {
	/** Reject a rename that only changes case, like a clash (HTTP 409). */
	caseOnlyRenameConflict?: boolean;
	/** Return uploads without a hash, as if it were not computed yet. */
	uploadWithoutHash?: boolean;
	/** Omit ETags, so writes cannot use `If-Match`. */
	withoutEtag?: boolean;
	/** Answer the activity endpoints with HTTP 404 `route_not_found`. */
	withoutActivities?: boolean;
	/** Ignore `with=file` in activity listings. */
	withoutFileDetails?: boolean;
	/** Answer the activity endpoints with HTTP 403 `forbidden`. */
	forbiddenActivities?: boolean;
	/** Return activities from the whole drive, ignoring the folder scope. */
	unscopedActivities?: boolean;
	/** Omit `response_at` from activity responses. */
	withoutResponseAt?: boolean;
}

const json = (status: number, body: unknown): HttpResponse => ({
	status,
	headers: { "content-type": "application/json" },
	text: JSON.stringify(body),
});
const ok = (data: unknown, extra = {}) =>
	json(200, { result: "success", data, ...extra });
const error = (status: number, code: string) =>
	json(status, { result: "error", error: { code } });

function fnv1a(data: Uint8Array): string {
	let hash = 0x811c9dc5;
	for (const byte of data) {
		hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, "0");
}

/**
 * In-memory stand-in for the parts of the kDrive REST API the backend uses.
 * Like kDrive, names are unique case-insensitively within a folder, deleted
 * items go to the trash and downloads redirect to another host.
 */
export class FakeKDrive {
	readonly requests: HttpRequest[] = [];
	/** Ids of items locked by another application (HTTP 403 `lock_error`). */
	readonly locked = new Set<number>();
	/** Ids of items reported with status `uploading`. */
	readonly uploading = new Set<number>();
	/** Called after each activity listing is computed, to inject races. */
	afterActivities?: () => void;
	/** Server time in seconds, used for activities; tests may advance it. */
	clock = 1_700_000_000;
	/** The activity log, oldest first; tests may append to it. */
	readonly activities: KDriveActivity[] = [];
	private readonly nodes = new Map<number, Node>();
	private nextId = 2;
	private nextActivityId = 1;

	constructor(readonly options: FakeKDriveOptions = {}) {
		this.nodes.set(1, this.node(1, "", "dir", 0));
	}

	/** Creates folders along a drive-relative path and returns the last id. */
	mkdirs(path: string): number {
		let id = 1;
		for (const name of path.split("/").filter(Boolean)) {
			const existing = this.child(id, name);
			if (existing) {
				id = existing.id;
			} else {
				id = this.add(this.node(this.nextId++, name, "dir", id)).id;
				this.log("file_create", id);
			}
		}
		return id;
	}

	/** Drive path of a node as kDrive reports it, e.g. `/Private/a.md`. */
	pathOf(id: number): string {
		const names: string[] = [];
		for (
			let n = this.nodes.get(id);
			n && n.id !== 1;
			n = this.nodes.get(n.parent)
		) {
			names.unshift(n.name);
		}
		return `/${names.join("/")}`;
	}

	/** Records an activity for a node at the current clock. */
	log(action: string, id: number, oldPath?: string): void {
		this.activities.push({
			id: this.nextActivityId++,
			created_at: this.clock,
			action,
			file_id: id,
			new_path: this.pathOf(id),
			...(oldPath === undefined ? {} : { old_path: oldPath }),
		});
	}

	request = async (req: HttpRequest): Promise<HttpResponse> => {
		this.requests.push(req);
		const url = new URL(req.url);
		if (url.origin === DOWNLOAD_HOST) {
			return this.serveDownload(req, url);
		}
		if (req.headers.Authorization !== `Bearer ${FAKE_TOKEN}`) {
			return error(401, "not_authorized");
		}
		const route = `${req.method} ${url.pathname.replace(`/drive/${FAKE_DRIVE_ID}`, "/drive/D")}`;
		const id = (pattern: RegExp): number | undefined => {
			const m = route.match(pattern);
			return m ? Number(m[1]) : undefined;
		};
		let m: number | undefined;
		if (route === "GET /2/drive/D") {
			return ok({ id: Number(FAKE_DRIVE_ID) });
		}
		m = id(/^GET \/3\/drive\/D\/files\/(\d+)\/files$/);
		if (m !== undefined) {
			return this.list(m, url);
		}
		m = id(/^GET \/3\/drive\/D\/files\/(\d+)$/);
		if (m !== undefined) {
			const node = this.live(m);
			return node ? ok(this.toFile(node)) : error(404, "object_not_found");
		}
		if (route === "GET /3/drive/D/files/activities") {
			return this.listActivities(1, url);
		}
		m = id(/^GET \/3\/drive\/D\/files\/(\d+)\/activities$/);
		if (m !== undefined) {
			return this.listActivities(m, url);
		}
		m = id(/^POST \/3\/drive\/D\/files\/(\d+)\/directory$/);
		if (m !== undefined) {
			return this.createDirectory(m, this.body(req).name);
		}
		const target = id(
			/^(?:POST|DELETE) \/[23]\/drive\/D\/files\/(\d+)(?:\/(?:rename|move\/\d+))?$/,
		);
		if (target !== undefined && this.locked.has(target)) {
			return error(403, "lock_error");
		}
		if (route === "POST /3/drive/D/upload") {
			return this.upload(req, url);
		}
		m = id(/^GET \/2\/drive\/D\/files\/(\d+)\/download$/);
		if (m !== undefined) {
			const node = this.live(m);
			return node?.type === "file"
				? {
						status: 302,
						headers: { Location: `${DOWNLOAD_HOST}/${node.id}?sig=x` },
						text: "",
					}
				: error(404, "object_not_found");
		}
		m = id(/^POST \/2\/drive\/D\/files\/(\d+)\/rename$/);
		if (m !== undefined) {
			const node = this.live(m);
			return node
				? this.moveNode(node, node.parent, this.body(req).name, true)
				: error(404, "object_not_found");
		}
		m = id(/^POST \/3\/drive\/D\/files\/(\d+)\/move\/(\d+)$/);
		if (m !== undefined) {
			const node = this.live(m);
			const { name } = this.body(req);
			return node
				? this.moveNode(
						node,
						Number(route.slice(route.lastIndexOf("/") + 1)),
						name ?? node.name,
						false,
					)
				: error(404, "object_not_found");
		}
		m = id(/^DELETE \/2\/drive\/D\/files\/(\d+)$/);
		if (m !== undefined) {
			const node = this.live(m);
			if (!node) {
				return error(404, "object_not_found");
			}
			node.trashed = true;
			this.log("file_trash", node.id);
			return ok({ cancel_id: "c", valid_until: 0 });
		}
		return error(404, "route_not_found");
	};

	private serveDownload(req: HttpRequest, url: URL): HttpResponse {
		if (req.headers.Authorization !== undefined) {
			return error(400, "unexpected_authorization");
		}
		const node = this.live(Number(url.pathname.slice(1)));
		if (!node) {
			return error(404, "object_not_found");
		}
		return {
			status: 200,
			headers: {},
			text: "",
			arrayBuffer: node.content.slice().buffer as ArrayBuffer,
		};
	}

	private list(id: number, url: URL): HttpResponse {
		const dir = this.live(id);
		if (dir?.type !== "dir") {
			return error(404, "object_not_found");
		}
		let items: Node[];
		if (url.searchParams.get("depth") === "unlimited") {
			if (id === 1) {
				return error(400, "validation_failed");
			}
			const walk = (parent: number): Node[] =>
				this.children(parent).flatMap((n) =>
					n.type === "dir" ? [n, ...walk(n.id)] : [n],
				);
			items = walk(id);
		} else {
			items = this.children(id);
		}
		// Three items per page to exercise pagination.
		const start = Number(url.searchParams.get("cursor") ?? 0);
		const more = start + 3 < items.length;
		return ok(
			items.slice(start, start + 3).map((n) => this.toFile(n)),
			{ has_more: more, cursor: more ? String(start + 3) : null },
		);
	}

	private listActivities(id: number, url: URL): HttpResponse {
		if (this.options.withoutActivities) {
			return error(404, "route_not_found");
		}
		if (this.options.forbiddenActivities) {
			return error(403, "forbidden");
		}
		const dir = this.live(id);
		if (dir?.type !== "dir") {
			return error(404, "object_not_found");
		}
		if (url.searchParams.get("depth") !== "unlimited") {
			return error(400, "validation_failed");
		}
		const prefix = id === 1 ? "/" : `${this.pathOf(id)}/`;
		const inside = (path?: string | null) =>
			typeof path === "string" &&
			(path === this.pathOf(id) || path.startsWith(prefix));
		const from = Number(url.searchParams.get("from_date") ?? 0);
		const items = this.activities
			.filter(
				(a) =>
					!(a.created_at < from) &&
					(this.options.unscopedActivities ||
						inside(a.new_path) ||
						inside(a.old_path)),
			)
			.map((a) => {
				// Activities pushed by tests may set `file` themselves.
				if ("file" in a || this.options.withoutFileDetails) {
					return a;
				}
				const node = this.nodes.get(a.file_id);
				return { ...a, file: node ? this.toFile(node) : null };
			});
		this.afterActivities?.();
		const limit = Number(url.searchParams.get("limit") ?? 10);
		const start = Number(url.searchParams.get("cursor") ?? 0);
		const more = start + limit < items.length;
		return ok(items.slice(start, start + limit), {
			has_more: more,
			cursor: more ? String(start + limit) : null,
			...(this.options.withoutResponseAt ? {} : { response_at: this.clock }),
		});
	}

	private createDirectory(parentId: number, name: string): HttpResponse {
		const parent = this.live(parentId);
		if (parent?.type !== "dir") {
			return error(404, "object_not_found");
		}
		if (this.clash(parentId, name)) {
			return error(409, "conflict_error");
		}
		const node = this.add(this.node(this.nextId++, name, "dir", parentId));
		this.log("file_create", node.id);
		return ok(this.toFile(node));
	}

	private upload(req: HttpRequest, url: URL): HttpResponse {
		const q = url.searchParams;
		const content = new Uint8Array(req.body as ArrayBuffer);
		if (Number(q.get("total_size")) !== content.byteLength) {
			return error(400, "upload_error");
		}
		const mtime = Number(q.get("last_modified_at") ?? 1_700_000_000);
		if (q.has("file_id")) {
			if (q.has("file_name") || q.has("directory_id") || q.has("conflict")) {
				return error(400, "validation_failed");
			}
			// Like kDrive (presumably), an upload by id follows the file even
			// into the trash; the backend must detect that.
			const node = this.nodes.get(Number(q.get("file_id")));
			if (node?.type !== "file") {
				return error(404, "object_not_found");
			}
			if (this.locked.has(node.id)) {
				return error(403, "lock_error");
			}
			const ifMatch = req.headers["If-Match"];
			if (ifMatch !== undefined && ifMatch !== this.etag(node)) {
				return error(412, "file_concurrent_modification_error");
			}
			this.setContent(node, content, mtime);
			this.log("file_update", node.id);
			return ok(this.toFile(node, this.options.uploadWithoutHash));
		}
		const parentId = Number(q.get("directory_id"));
		if (this.live(parentId)?.type !== "dir") {
			return error(404, "upload_destination_not_found_error");
		}
		const name = q.get("file_name") ?? "";
		const existing = this.clash(parentId, name);
		if (existing) {
			if (q.get("conflict") !== "version" || existing.type !== "file") {
				return error(409, "file_already_exists_error");
			}
			if (this.locked.has(existing.id)) {
				return error(403, "lock_error");
			}
			this.setContent(existing, content, mtime);
			this.log("file_update", existing.id);
			return ok(this.toFile(existing, this.options.uploadWithoutHash));
		}
		const node = this.add(this.node(this.nextId++, name, "file", parentId));
		this.setContent(node, content, mtime);
		this.log("file_create", node.id);
		return ok(this.toFile(node, this.options.uploadWithoutHash));
	}

	private moveNode(
		node: Node,
		parentId: number,
		name: string,
		rename: boolean,
	): HttpResponse {
		const parent = this.live(parentId);
		if (parent?.type !== "dir") {
			return error(rename ? 404 : 400, "destination_not_a_directory");
		}
		for (let p: Node | undefined = parent; p; p = this.nodes.get(p.parent)) {
			if (p.id === node.id) {
				return error(400, "file_not_moved_error");
			}
		}
		const clash = this.clash(parentId, name);
		const caseOnly = clash?.id === node.id && node.name !== name;
		if (
			(clash && clash.id !== node.id) ||
			(caseOnly && this.options.caseOnlyRenameConflict)
		) {
			return error(409, "conflict_error");
		}
		const oldPath = this.pathOf(node.id);
		node.parent = parentId;
		node.name = name;
		this.log(rename ? "file_rename" : "file_move", node.id, oldPath);
		return ok({ cancel_id: "c", valid_until: 0 });
	}

	/**
	 * Renames, moves, trashes or restores an item as another client would,
	 * and logs the activity.
	 */
	move(
		id: number,
		change: { name?: string; parent?: number; trash?: boolean },
	) {
		const node = this.nodes.get(id);
		if (node) {
			const oldPath = this.pathOf(id);
			const moved =
				(change.name ?? node.name) !== node.name ||
				(change.parent ?? node.parent) !== node.parent;
			node.name = change.name ?? node.name;
			node.parent = change.parent ?? node.parent;
			if (moved) {
				this.log("file_move", id, oldPath);
			}
			if (change.trash !== undefined && change.trash !== node.trashed) {
				node.trashed = change.trash;
				this.log(change.trash ? "file_trash" : "file_restore", id);
			}
		}
	}

	/** Drive paths of the items moved to the trash themselves, sorted. */
	trashed(): string[] {
		const pathOf = (node: Node): string => {
			const parent = this.nodes.get(node.parent);
			return parent && parent.id !== 1
				? `${pathOf(parent)}/${node.name}`
				: node.name;
		};
		return [...this.nodes.values()]
			.filter((n) => n.trashed)
			.map(pathOf)
			.sort();
	}

	/** Creates a file as another client would, and logs the activity. */
	addFile(parent: number, name: string, text: string): number {
		const node = this.add(this.node(this.nextId++, name, "file", parent));
		this.setContent(node, new TextEncoder().encode(text), this.clock);
		this.log("file_create", node.id);
		return node.id;
	}

	/** Changes a file's content as another client would. */
	edit(id: number, text: string): void {
		const node = this.nodes.get(id);
		if (node) {
			this.setContent(
				node,
				new TextEncoder().encode(text),
				node.lastModifiedAt + 1,
			);
			this.log("file_update", id);
		}
	}

	private setContent(node: Node, content: Uint8Array, mtime: number): void {
		node.content = content;
		node.lastModifiedAt = mtime;
		node.version++;
	}

	private etag(node: Node): string {
		return `${fnv1a(node.content)}${node.version.toString(16).padStart(8, "0")}`;
	}

	private node(
		id: number,
		name: string,
		type: "dir" | "file",
		parent: number,
	): Node {
		return {
			id,
			name,
			type,
			parent,
			trashed: false,
			content: new Uint8Array(),
			lastModifiedAt: 1_700_000_000,
			version: 0,
		};
	}

	private add(node: Node): Node {
		this.nodes.set(node.id, node);
		return node;
	}

	/** The node, unless it or an ancestor is in the trash. */
	private live(id: number): Node | undefined {
		const node = this.nodes.get(id);
		for (let p = node; p; p = this.nodes.get(p.parent)) {
			if (p.trashed) {
				return undefined;
			}
		}
		return node;
	}

	private children(parent: number): Node[] {
		return [...this.nodes.values()].filter(
			(n) => n.parent === parent && n.id !== 1 && !n.trashed,
		);
	}

	private child(parent: number, name: string): Node | undefined {
		return this.children(parent).find((n) => n.name === name);
	}

	private clash(parent: number, name: string): Node | undefined {
		const lower = name.toLowerCase();
		return this.children(parent).find((n) => n.name.toLowerCase() === lower);
	}

	private body(req: HttpRequest): { name: string } {
		return JSON.parse(String(req.body));
	}

	private toFile(node: Node, withoutHash = false): KDriveFile {
		const file: KDriveFile = {
			id: node.id,
			name: node.name,
			type: node.type,
			status: node.trashed
				? "trashed"
				: !this.live(node.id)
					? "trash_inherited"
					: this.uploading.has(node.id)
						? "uploading"
						: "ok",
			last_modified_at: node.lastModifiedAt,
			parent_id: node.parent,
		};
		if (node.type === "file") {
			file.size = node.content.byteLength;
			file.hash = withoutHash ? null : `xxh3:${fnv1a(node.content)}`;
			file.etag = this.options.withoutEtag ? null : this.etag(node);
		}
		return file;
	}
}
