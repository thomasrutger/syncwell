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
}

/**
 * Performs one HTTP request. Rejects only when no response was received
 * (offline, DNS, TLS, timeout).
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
		options: { query?: Query; json?: unknown } = {},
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
	 * Sends a request, retrying after HTTP 429 with the server's
	 * `Retry-After` delay or exponential backoff (1 s, 2 s, 4 s, ...).
	 */
	private async send<T>(
		method: string,
		path: string,
		options: { query?: Query; json?: unknown },
	): Promise<Envelope<T>> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.sendOnce<T>(method, path, options);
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

	private async sendOnce<T>(
		method: string,
		path: string,
		options: { query?: Query; json?: unknown },
	): Promise<Envelope<T>> {
		const url = this.baseUrl + path + queryString(options.query);
		const request: HttpRequest = {
			url,
			method,
			headers: { Authorization: `Bearer ${this.token}` },
		};
		if (options.json !== undefined) {
			request.contentType = "application/json";
			request.body = JSON.stringify(options.json);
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
		const envelope = parseEnvelope<T>(response.text);
		if (
			response.status < 200 ||
			response.status >= 300 ||
			envelope?.result === "error"
		) {
			throw toBackendError(method, path, response, envelope);
		}
		if (envelope === undefined) {
			throw new OtherBackendError(
				`Unexpected non-JSON response from kDrive (${method} ${path}).`,
			);
		}
		return envelope;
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
	if (status === 409) {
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
