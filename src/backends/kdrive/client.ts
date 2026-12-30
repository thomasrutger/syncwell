import {
	AuthError,
	type BackendError,
	ConflictError,
	NetworkError,
	NotFoundError,
	OtherBackendError,
	RateLimitError,
} from "../backend";
import { KDriveBusyError, KDriveForbiddenError } from "./errors";

export const KDRIVE_API_BASE = "https://api.infomaniak.com";

/** A plain HTTP request, shaped after Obsidian's `RequestUrlParam`. */
export interface HttpRequest {
	url: string;
	method: string;
	headers: Record<string, string>;
	contentType?: string;
	body?: string | ArrayBuffer;
}

/** A plain HTTP response. Non-2xx statuses must resolve, not reject. */
export interface HttpResponse {
	status: number;
	headers: Record<string, string>;
	text: string;
	/** Raw body; required for downloads. */
	arrayBuffer?: ArrayBuffer;
}

/**
 * Performs one HTTP request. Rejects only when no response was received
 * (offline, DNS, TLS, timeout). May follow redirects itself; if it does not,
 * a 3xx response with a `Location` header must resolve as is.
 */
export type RequestFn = (request: HttpRequest) => Promise<HttpResponse>;

/** Infomaniak's response envelope. */
interface Envelope<T> {
	result?: "success" | "error" | "asynchronous";
	data?: T;
	error?: { code?: string; description?: string };
	cursor?: string | null;
	has_more?: boolean;
	/** Server time in seconds when the dataset was generated. */
	response_at?: number;
}

/** A file or directory as returned by the kDrive API (fields we use). */
export interface KDriveFile {
	id: number;
	name: string;
	type: "dir" | "file" | string;
	/** `ok`, `locked`, `uploading`, `trashed`, `trash_inherited` or null. */
	status?: string | null;
	/** Size in bytes (files only). */
	size?: number | null;
	/** Modification time in seconds since the Unix epoch. */
	last_modified_at: number;
	parent_id?: number;
	/** Content hash (e.g. `xxh3:...`), requested with `with=hash`; null while not computed. */
	hash?: string | null;
	/**
	 * Entity tag of the current content, requested with `with=etag`. Only
	 * used as an upload precondition (`If-Match`), never as a revision.
	 */
	etag?: string | null;
}

/** An entry of the kDrive activity log (fields we use). */
export interface KDriveActivity {
	id: number;
	/** Time of the activity in seconds since the Unix epoch. */
	created_at: number;
	/** E.g. `file_create`, `file_update`, `file_rename`, `file_trash`. */
	action: string;
	file_id: number;
	/**
	 * Drive path after the activity, e.g. `/Private/notes/a.md` (format
	 * assumed from the spec's example, unverified).
	 */
	new_path?: string | null;
	/** Drive path before the activity (renames and moves). */
	old_path?: string | null;
	/** The item in its current state, requested with `with=file`; null once deleted. */
	file?: KDriveFile | null;
}

/** Activities of a folder subtree, see {@link KDriveClient.listActivities}. */
export interface ActivityPage {
	activities: KDriveActivity[];
	/** Server time in seconds when the first page was generated, if reported. */
	responseAt?: number;
	/** Whether listing stopped at `maxItems` before the end. */
	truncated: boolean;
}

/** Extra fields requested for every file or directory. */
const FILE_FIELDS = "hash,etag";

export type Query = Record<string, string | number | undefined>;

/** Page size for paginated listings (the API maximum). */
const PAGE_LIMIT = 1000;

/**
 * Largest file the single-request upload endpoint accepts (1 GB). Larger
 * files would need an upload session with chunks, which is not implemented.
 */
export const KDRIVE_MAX_UPLOAD_BYTES = 1_000_000_000;

/** Redirects followed by {@link KDriveClient.download}. */
const MAX_REDIRECTS = 5;

/** What the upload endpoint does when the name already exists. */
export type UploadConflict = "error" | "version";

/** Upload by name into a directory. */
export interface UploadByName {
	directoryId: number;
	fileName: string;
	/** `error` never overwrites; `version` replaces the existing content. */
	conflict: UploadConflict;
	/** Modification time to record, in seconds since the Unix epoch. */
	lastModifiedAt: number;
}

/** Replace the content of an existing file, identified by id. */
export interface UploadById {
	fileId: number;
	/**
	 * ETag the file must still have; otherwise kDrive rejects the upload
	 * with HTTP 412 ({@link ConflictError}).
	 */
	ifMatch?: string;
	/** Modification time to record, in seconds since the Unix epoch. */
	lastModifiedAt: number;
}

export type UploadParams = UploadByName | UploadById;

/** Whether `etag` is a value kDrive accepts in `If-Match`. */
export function isValidEtag(etag: string | null | undefined): etag is string {
	return typeof etag === "string" && /^[a-fA-F0-9]{16,32}$/.test(etag);
}

/** kDrive error codes for items that are temporarily locked or busy. */
const BUSY_CODES = new Set([
	"lock_error",
	"still_uploading_error",
	"upload_not_terminated_error",
	"upload_by_another_user_not_terminated_error",
]);

interface SendOptions {
	query?: Query;
	json?: unknown;
	body?: ArrayBuffer;
	contentType?: string;
	headers?: Record<string, string>;
}

export interface KDriveClientOptions {
	baseUrl?: string;
	/** Retries after HTTP 429 before giving up (default 4). */
	maxRetries?: number;
	/**
	 * Longest wait before a retry (default 60 s). A `Retry-After` beyond this
	 * fails immediately with a {@link RateLimitError}.
	 */
	maxRetryDelayMs?: number;
	/** Waits `ms` milliseconds; replaceable in tests. */
	sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Thin kDrive REST client: adds the Bearer token, unwraps the
 * `{result, data, error}` envelope and maps failures to {@link BackendError}s.
 */
export class KDriveClient {
	private readonly baseUrl: string;
	private readonly maxRetries: number;
	private readonly maxRetryDelayMs: number;
	private readonly sleep: (ms: number) => Promise<void>;

	constructor(
		readonly driveId: string,
		private readonly token: string,
		private readonly request: RequestFn,
		options: KDriveClientOptions = {},
	) {
		this.baseUrl = options.baseUrl ?? KDRIVE_API_BASE;
		this.maxRetries = options.maxRetries ?? 4;
		this.maxRetryDelayMs = options.maxRetryDelayMs ?? 60_000;
		this.sleep = options.sleep ?? defaultSleep;
	}

	/** Sends a request and returns the envelope's `data`. */
	async call<T>(
		method: string,
		path: string,
		options: SendOptions = {},
	): Promise<T> {
		return (await this.send<T>(method, path, options)).data as T;
	}

	/**
	 * Fetches every page of a cursor-paginated GET endpoint.
	 * @throws OtherBackendError if a page says more items follow but has no
	 *   usable cursor: a truncated listing must never pass as complete, or
	 *   the missing items would look deleted.
	 */
	async getAll<T>(path: string, query: Query = {}): Promise<T[]> {
		return (await this.getPages<T>(path, query)).items;
	}

	/**
	 * Fetches the pages of a cursor-paginated GET endpoint, stopping early
	 * once more than `maxItems` items arrived.
	 */
	private async getPages<T>(
		path: string,
		query: Query,
		maxItems = Number.POSITIVE_INFINITY,
	): Promise<{ items: T[]; responseAt?: number; truncated: boolean }> {
		const items: T[] = [];
		let responseAt: number | undefined;
		let cursor: string | undefined;
		for (;;) {
			const page = await this.send<T[]>("GET", path, {
				query: { ...query, limit: PAGE_LIMIT, cursor },
			});
			if (cursor === undefined && typeof page.response_at === "number") {
				responseAt = page.response_at;
			}
			items.push(...(page.data ?? []));
			if (!page.has_more) {
				return { items, responseAt, truncated: false };
			}
			if (items.length > maxItems) {
				return { items, responseAt, truncated: true };
			}
			if (typeof page.cursor !== "string" || page.cursor === "") {
				throw new OtherBackendError(
					`kDrive reported more items without a page cursor (GET ${path}).`,
				);
			}
			if (page.cursor === cursor) {
				throw new OtherBackendError(
					`kDrive returned the same page cursor twice (GET ${path}).`,
				);
			}
			cursor = page.cursor;
		}
	}

	/** Lists the direct children of a directory, following pagination. */
	listChildren(dirId: number): Promise<KDriveFile[]> {
		return this.getAll<KDriveFile>(
			`/3/drive/${this.driveId}/files/${dirId}/files`,
			{ with: FILE_FIELDS },
		);
	}

	/**
	 * Lists everything below a directory, recursively, following pagination.
	 * Not supported on the drive root (id 1).
	 */
	listDescendants(dirId: number): Promise<KDriveFile[]> {
		return this.getAll<KDriveFile>(
			`/3/drive/${this.driveId}/files/${dirId}/files`,
			{ with: FILE_FIELDS, depth: "unlimited" },
		);
	}

	/**
	 * Lists the activities of a folder and everything below it (the whole
	 * drive for the root, id 1) since `fromDate` (seconds), following
	 * pagination. Without `fromDate`, fetches only one small page, e.g. to
	 * learn the server time from `responseAt`.
	 *
	 * Unverified: `from_date` is not in the published v3 spec (which lists
	 * `from` without a unit); it is what Infomaniak's own kDrive apps send.
	 * Callers must not rely on it being applied or inclusive.
	 */
	async listActivities(
		folderId: number,
		fromDate?: number,
		maxItems?: number,
	): Promise<ActivityPage> {
		const path =
			folderId === 1
				? `/3/drive/${this.driveId}/files/activities`
				: `/3/drive/${this.driveId}/files/${folderId}/activities`;
		const query: Query = { depth: "unlimited", with: "file" };
		if (fromDate === undefined) {
			const page = await this.send<KDriveActivity[]>("GET", path, {
				query: { ...query, limit: 5 },
			});
			return {
				activities: page.data ?? [],
				responseAt:
					typeof page.response_at === "number" ? page.response_at : undefined,
				truncated: Boolean(page.has_more),
			};
		}
		const { items, responseAt, truncated } =
			await this.getPages<KDriveActivity>(
				path,
				{ ...query, from_date: fromDate },
				maxItems,
			);
		return { activities: items, responseAt, truncated };
	}

	/** Fetches one file or directory by id. */
	getFile(fileId: number): Promise<KDriveFile> {
		return this.call<KDriveFile>(
			"GET",
			`/3/drive/${this.driveId}/files/${fileId}`,
			{ query: { with: FILE_FIELDS } },
		);
	}

	/** Creates a directory named `name` in `parentId`. */
	createDirectory(parentId: number, name: string): Promise<KDriveFile> {
		return this.call<KDriveFile>(
			"POST",
			`/3/drive/${this.driveId}/files/${parentId}/directory`,
			{ json: { name } },
		);
	}

	/**
	 * Uploads a file in a single request (at most
	 * {@link KDRIVE_MAX_UPLOAD_BYTES}) and returns it.
	 * @throws ConflictError if the name exists and `conflict` is `error`, or
	 *   the file no longer matches `ifMatch`.
	 */
	upload(params: UploadParams, data: ArrayBuffer): Promise<KDriveFile> {
		if (data.byteLength > KDRIVE_MAX_UPLOAD_BYTES) {
			return Promise.reject(
				new OtherBackendError(
					"Files larger than 1 GB cannot be uploaded to kDrive yet.",
				),
			);
		}
		const target: Query =
			"fileId" in params
				? { file_id: params.fileId }
				: {
						directory_id: params.directoryId,
						file_name: params.fileName,
						conflict: params.conflict,
					};
		const headers: Record<string, string> = {};
		if ("fileId" in params && params.ifMatch !== undefined) {
			headers["If-Match"] = params.ifMatch;
		}
		return this.call<KDriveFile>("POST", `/3/drive/${this.driveId}/upload`, {
			query: {
				...target,
				total_size: data.byteLength,
				last_modified_at: params.lastModifiedAt,
				with: FILE_FIELDS,
			},
			body: data,
			contentType: "application/octet-stream",
			headers,
		});
	}

	/**
	 * Downloads a file's content. kDrive answers with a redirect to its own
	 * download host. Obsidian's `requestUrl` follows it itself (whether the
	 * platform forwards the token there is up to Electron/Capacitor; the
	 * target is Infomaniak either way). Transports that surface the 3xx are
	 * followed here, without the token. The whole file is held in memory.
	 */
	async download(fileId: number): Promise<ArrayBuffer> {
		const path = `/2/drive/${this.driveId}/files/${fileId}/download`;
		let url = this.baseUrl + path;
		for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
			const response = await this.exchange("GET", url, path, {});
			const location = header(response.headers, "location");
			if (response.status >= 300 && response.status < 400 && location) {
				url = new URL(location, url).toString();
				continue;
			}
			if (response.arrayBuffer === undefined) {
				throw new OtherBackendError(
					`kDrive returned no binary content (GET ${path}).`,
				);
			}
			return response.arrayBuffer;
		}
		throw new OtherBackendError(
			`Too many redirects from kDrive (GET ${path}).`,
		);
	}

	/** Renames a file or directory in place. */
	async rename(fileId: number, name: string): Promise<void> {
		await this.call("POST", `/2/drive/${this.driveId}/files/${fileId}/rename`, {
			json: { name },
		});
	}

	/**
	 * Moves a file or directory into `directoryId` under `name`.
	 * @throws ConflictError if the name already exists there.
	 */
	async move(fileId: number, directoryId: number, name: string): Promise<void> {
		await this.call(
			"POST",
			`/3/drive/${this.driveId}/files/${fileId}/move/${directoryId}`,
			{ json: { name, conflict: "error" } },
		);
	}

	/** Moves a file or directory to the kDrive trash. */
	async trash(fileId: number): Promise<void> {
		await this.call("DELETE", `/2/drive/${this.driveId}/files/${fileId}`);
	}

	/**
	 * Sends a request, retrying after HTTP 429 with the server's
	 * `Retry-After` delay or exponential backoff (1 s, 2 s, 4 s, ...).
	 */
	private async send<T>(
		method: string,
		path: string,
		options: SendOptions,
	): Promise<Envelope<T>> {
		const url = this.baseUrl + path + queryString(options.query);
		const response = await this.exchange(method, url, path, options);
		const envelope = parseEnvelope<T>(response.text);
		if (envelope?.result === "error") {
			throw toBackendError(method, path, response, envelope);
		}
		if (envelope === undefined) {
			throw new OtherBackendError(
				`Unexpected non-JSON response from kDrive (${method} ${path}).`,
			);
		}
		return envelope;
	}

	/**
	 * Sends one request to `url`, retrying after HTTP 429, and resolves with
	 * any 2xx or redirect response. `path` labels errors.
	 */
	private async exchange(
		method: string,
		url: string,
		path: string,
		options: SendOptions,
	): Promise<HttpResponse> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.exchangeOnce(method, url, path, options);
			} catch (error) {
				if (!(error instanceof RateLimitError) || attempt >= this.maxRetries) {
					throw error;
				}
				const delay = error.retryAfterMs ?? 1000 * 2 ** attempt;
				if (delay > this.maxRetryDelayMs) {
					throw error;
				}
				await this.sleep(delay);
			}
		}
	}

	private async exchangeOnce(
		method: string,
		url: string,
		path: string,
		options: SendOptions,
	): Promise<HttpResponse> {
		const headers: Record<string, string> = { ...options.headers };
		// Obsidian's requestUrl follows redirects itself, so this guard only
		// applies to transports that surface the 3xx (e.g. tests); with
		// requestUrl the redirect target is Infomaniak's own download host.
		if (new URL(url).origin === new URL(this.baseUrl).origin) {
			headers.Authorization = `Bearer ${this.token}`;
		}
		const request: HttpRequest = { url, method, headers };
		if (options.json !== undefined) {
			request.contentType = "application/json";
			request.body = JSON.stringify(options.json);
		} else if (options.body !== undefined) {
			request.contentType = options.contentType;
			request.body = options.body;
		}
		let response: HttpResponse;
		try {
			response = await this.request(request);
		} catch (cause) {
			throw new NetworkError(
				`Could not reach kDrive (${method} ${path}): ${errorText(cause)}`,
				{ cause },
			);
		}
		const redirect =
			response.status >= 300 &&
			response.status < 400 &&
			header(response.headers, "location") !== undefined;
		if ((response.status < 200 || response.status >= 300) && !redirect) {
			throw toBackendError(
				method,
				path,
				response,
				parseEnvelope(response.text),
			);
		}
		return response;
	}
}

function queryString(query: Query | undefined): string {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(query ?? {})) {
		if (value !== undefined) {
			params.set(key, String(value));
		}
	}
	const s = params.toString();
	return s === "" ? "" : `?${s}`;
}

function parseEnvelope<T>(text: string): Envelope<T> | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null
			? (value as Envelope<T>)
			: undefined;
	} catch {
		return undefined;
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function header(headers: Record<string, string>, name: string) {
	const key = Object.keys(headers).find(
		(k) => k.toLowerCase() === name.toLowerCase(),
	);
	return key === undefined ? undefined : headers[key];
}

/** Parses a `Retry-After` header (seconds or HTTP date) to milliseconds. */
export function parseRetryAfter(
	value: string | undefined,
	now = Date.now(),
): number | undefined {
	if (value === undefined || value.trim() === "") {
		return undefined;
	}
	if (/^\d+$/.test(value.trim())) {
		return Number(value.trim()) * 1000;
	}
	const date = Date.parse(value);
	return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function toBackendError(
	method: string,
	path: string,
	response: HttpResponse,
	envelope: Envelope<unknown> | undefined,
): BackendError {
	const { status } = response;
	const code = envelope?.error?.code;
	const description = envelope?.error?.description;
	const detail = [code, description].filter(Boolean).join(": ");
	const suffix = `(HTTP ${status} on ${method} ${path}${detail ? `; ${detail}` : ""})`;
	if (code !== undefined && BUSY_CODES.has(code)) {
		return new KDriveBusyError(
			`The item on kDrive is locked or still uploading; try again later ${suffix}`,
		);
	}
	if (status === 401) {
		return new AuthError(
			`kDrive rejected the API token: it is invalid or has expired. Create a new token with the kDrive scope in the Infomaniak Manager. ${suffix}`,
		);
	}
	if (status === 403) {
		return new KDriveForbiddenError(
			`kDrive denied access (${code ?? "forbidden"}): check that the API token has the kDrive scope and that your account has permission for this drive and folder. ${suffix}`,
		);
	}
	if (status === 404) {
		return new NotFoundError(`Not found on kDrive ${suffix}`);
	}
	if (status === 409 || status === 412) {
		return new ConflictError(`Conflict on kDrive ${suffix}`);
	}
	if (status === 429) {
		const retryAfterMs = parseRetryAfter(
			header(response.headers, "retry-after"),
		);
		return new RateLimitError(
			`kDrive rate limit reached; try again later ${suffix}`,
			retryAfterMs,
		);
	}
	if (status >= 500) {
		return new NetworkError(`kDrive server error ${suffix}`);
	}
	return new OtherBackendError(`kDrive request failed ${suffix}`);
}
