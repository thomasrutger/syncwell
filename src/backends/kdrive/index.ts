import type { RequestFn } from "./client";
import type { KDriveConfig } from "./config";
import { KDriveConnection } from "./connection";
import { obsidianRequest } from "./obsidian-request";

export type { HttpRequest, HttpResponse, RequestFn } from "./client";
export type { KDriveConfig } from "./config";
export { type CheckConnectionOptions, KDriveConnection } from "./connection";

/** Creates a kDrive connection; requests go through Obsidian's `requestUrl`. */
export function createKDriveConnection(
	config: KDriveConfig,
	request: RequestFn = obsidianRequest,
): KDriveConnection {
	return new KDriveConnection(config, request);
}
