import { InvalidPathError, normalisePath } from "../backend";

/** Settings needed to talk to a kDrive. */
export interface KDriveConfig {
	/** Numeric kDrive id (the number after `/drive/` in the web app URL). */
	driveId: string;
	/** Infomaniak personal API token with the kDrive scope. */
	token: string;
	/** Remote folder that holds the vault, e.g. `/Private/notes`. */
	remoteFolder: string;
}

/**
 * Validates a config and returns it with the remote folder normalised to a
 * drive-relative path without leading slash (`""` is the drive root).
 * @throws InvalidPathError for a malformed drive id, token or folder.
 */
export function normaliseConfig(config: KDriveConfig): KDriveConfig {
	const driveId = config.driveId.trim();
	if (!/^[1-9][0-9]*$/.test(driveId)) {
		throw new InvalidPathError(
			`Invalid kDrive ID "${config.driveId}": expected a positive number.`,
		);
	}
	const token = config.token.trim();
	if (token === "") {
		throw new InvalidPathError("The kDrive API token is empty.");
	}
	return { driveId, token, remoteFolder: normalisePath(config.remoteFolder) };
}
