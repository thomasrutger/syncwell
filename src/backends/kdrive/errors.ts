import { AuthError, NetworkError } from "../backend";

/**
 * Thrown when an item on kDrive is not in a final state (e.g. still
 * uploading, locked by another application, or an unknown status). Hiding it
 * would look like a remote deletion, so the sync must be retried later
 * instead. It is a {@link NetworkError}, so the engine treats it as transient.
 */
export class KDriveBusyError extends NetworkError {}

/**
 * kDrive denied access (HTTP 403): the token lacks a scope or the account
 * lacks permission for the item.
 */
export class KDriveForbiddenError extends AuthError {}
