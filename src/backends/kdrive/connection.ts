import { NotFoundError, normalisePath } from "../backend";
import {
	KDriveClient,
	type KDriveClientOptions,
	type RequestFn,
} from "./client";
import { type KDriveConfig, normaliseConfig } from "./config";
import { PathResolver, type ResolvedFile } from "./resolver";

export interface CheckConnectionOptions {
	/** Create the remote folder (and missing parents) if it does not exist. */
	createFolder?: boolean;
}

/**
 * Foundation of the kDrive backend: validated config, API client and path
 * resolution relative to the configured remote folder.
 * `KDriveBackend` implements the backend operations on top of this.
 */
export class KDriveConnection {
	readonly config: KDriveConfig;
	readonly client: KDriveClient;
	readonly resolver: PathResolver;

	/**
	 * @param request HTTP function; pass `obsidianRequest` in the plugin and a
	 *   fake in tests.
	 */
	constructor(
		config: KDriveConfig,
		request: RequestFn,
		clientOptions?: KDriveClientOptions,
	) {
		this.config = normaliseConfig(config);
		this.client = new KDriveClient(
			this.config.driveId,
			this.config.token,
			request,
			clientOptions,
		);
		this.resolver = new PathResolver(this.client);
	}

	/**
	 * Converts a vault-relative path to a drive-relative path inside the
	 * remote folder.
	 * @throws InvalidPathError if the path contains `..`.
	 */
	drivePath(vaultPath: string): string {
		const path = normalisePath(vaultPath);
		const root = this.config.remoteFolder;
		if (path === "") {
			return root;
		}
		return root === "" ? path : `${root}/${path}`;
	}

	/** Resolves a normalised vault-relative path to a kDrive file. */
	async resolve(vaultPath: string): Promise<ResolvedFile | null> {
		return this.resolver.resolve(this.drivePath(vaultPath));
	}

	/**
	 * Verifies the token, the drive and the remote folder.
	 * @throws AuthError for an invalid/expired token or missing kDrive scope.
	 * @throws NotFoundError if the drive or remote folder does not exist.
	 * @throws ConflictError if the remote folder path is a file.
	 */
	async checkConnection(options: CheckConnectionOptions = {}): Promise<void> {
		try {
			await this.client.call("GET", `/2/drive/${this.config.driveId}`);
		} catch (error) {
			if (error instanceof NotFoundError) {
				throw new NotFoundError(
					`kDrive ${this.config.driveId} was not found. Check the kDrive ID (the number after /drive/ in the kDrive web address).`,
					{ cause: error },
				);
			}
			throw error;
		}
		this.resolver.clear();
		const folder = this.config.remoteFolder;
		if (options.createFolder) {
			await this.resolver.ensureFolder(folder);
		} else {
			await this.resolver.requireFolder(folder);
		}
	}
}
