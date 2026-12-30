import type { KDriveClientOptions, RequestFn } from "./client";
import type { KDriveConfig } from "./config";
import { KDriveConnection } from "./connection";
import { KDriveBackend } from "./kdrive-backend";
import { obsidianRequest } from "./obsidian-request";

export type {
	HttpRequest,
	HttpResponse,
	KDriveClientOptions,
	RequestFn,
} from "./client";
export { KDRIVE_MAX_UPLOAD_BYTES } from "./client";
export type { KDriveConfig } from "./config";
export { type CheckConnectionOptions, KDriveConnection } from "./connection";
export { KDriveBackend, KDriveBusyError } from "./kdrive-backend";

/** Creates a kDrive connection; requests go through Obsidian's `requestUrl`. */
export function createKDriveConnection(
	config: KDriveConfig,
	request: RequestFn = obsidianRequest,
): KDriveConnection {
	return new KDriveConnection(config, request);
}

/** Creates the kDrive backend; requests go through Obsidian's `requestUrl`. */
export function createKDriveBackend(
	config: KDriveConfig,
	request: RequestFn = obsidianRequest,
	clientOptions?: KDriveClientOptions,
): KDriveBackend {
	return new KDriveBackend(
		new KDriveConnection(config, request, clientOptions),
	);
}
