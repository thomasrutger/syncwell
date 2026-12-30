import { requestUrl } from "obsidian";
import type { HttpRequest, HttpResponse, RequestFn } from "./client";

/**
 * {@link RequestFn} backed by Obsidian's `requestUrl`, which works on mobile
 * and is not subject to CORS. Never use `fetch` for kDrive requests.
 */
export const obsidianRequest: RequestFn = async (
	request: HttpRequest,
): Promise<HttpResponse> => {
	const response = await requestUrl({ ...request, throw: false });
	// Getters, so a binary download is not decoded as text and vice versa.
	return {
		status: response.status,
		headers: response.headers,
		get text() {
			return response.text;
		},
		get arrayBuffer() {
			return response.arrayBuffer;
		},
	};
};
