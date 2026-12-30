import {
	AuthError,
	type BackendError,
	ConflictError,
	NetworkError,
	NotFoundError,
	OtherBackendError,
	RateLimitError,
} from "../backend";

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
}

/** Extra fields requested for every file or directory. */
const FILE_FIELDS = "hash";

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

export interface UploadParams {
	directoryId: number;
	fileName: string;
	/** `error` never overwrites; `version` replaces the existing content. */
	conflict: UploadConflict;
	/** Modification time to record, in seconds since the Unix epoch. */
	lastModifiedAt: number;
}

interface SendOptions {
	query?: Query;
	json?: unknown;
	body?: ArrayBuffer;
	contentType?: string;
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

	/** Fetches every page of a cursor-paginated GET endpoint. */
	async getAll<T>(path: string, query: Query = {}): Promise<T[]> {
		const items: T[] = [];
		let cursor: string | undefined;
		for (;;) {
			const page = await this.send<T[]>("GET", path, {
				query: { ...query, limit: PAGE_LIMIT, cursor },
			});
			items.push(...(page.data ?? []));
			if (!page.has_more || !page.cursor) {
				return items;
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
	 * @throws ConflictError if the name exists and `conflict` is `error`.
	 */
	upload(params: UploadParams, data: ArrayBuffer): Promise<KDriveFile> {
		if (data.byteLength > KDRIVE_MAX_UPLOAD_BYTES) {
			return Promise.reject(
				new OtherBackendError(
					`"${params.fileName}" is larger than 1 GB, which kDrive uploads do not support yet.`,
				),
			);
		}
		return this.call<KDriveFile>("POST", `/3/drive/${this.driveId}/upload`, {
			query: {
				directory_id: params.directoryId,
				file_name: params.fileName,
				total_size: data.byteLength,
				conflict: params.conflict,
				last_modified_at: params.lastModifiedAt,
				with: FILE_FIELDS,
			},
			body: data,
			contentType: "application/octet-stream",
		});
	}

	/**
	 * Downloads a file's content, following redirects to the download host.
	 * The token is only sent to the API host.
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
		const headers: Record<string, string> = {};
		// Never leak the token to another host (e.g. a download redirect).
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
	if (status === 401) {
		return new AuthError(
			`kDrive rejected the API token: it is invalid or has expired. Create a new token with the kDrive scope in the Infomaniak Manager. ${suffix}`,
		);
	}
	if (status === 403) {
		return new AuthError(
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
