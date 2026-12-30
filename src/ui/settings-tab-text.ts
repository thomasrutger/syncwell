/** Plain-text helpers for the settings tab (no Obsidian imports). */

import { BackendError } from "../backends/backend";
import { parsePatterns, validatePattern } from "../engine/ignore";

/** Notice text for a successful connection test. */
export function connectionOkMessage(
	remoteFolder: string,
	created: boolean,
): string {
	const folder = `/${remoteFolder.trim().replace(/^\/+|\/+$/g, "")}`;
	return created
		? `Syncwell: connected to kDrive. Remote folder ${folder} is ready.`
		: `Syncwell: connected to kDrive. Remote folder ${folder} exists.`;
}

/** Notice text for a failed connection test. Never includes the token. */
export function connectionErrorMessage(error: unknown): string {
	if (!(error instanceof BackendError)) {
		const detail = error instanceof Error ? error.message : String(error);
		return `Syncwell: connection test failed: ${detail}`;
	}
	const hint: Record<BackendError["code"], string> = {
		auth: " Check that the API token is valid and has the kDrive scope.",
		"not-found": "",
		conflict: "",
		"rate-limit": " Try again in a minute.",
		network: " Check your internet connection.",
		"invalid-path": "",
		other: "",
	};
	let extra = hint[error.code];
	if (error.code === "not-found" && /folder/i.test(error.message)) {
		extra = ' Use "Create folder" to create it.';
	}
	return `Syncwell: connection test failed. ${error.message}${extra}`;
}

/** Problems in ignore pattern text, as `line N: message`. */
export function ignorePatternErrors(text: string): string[] {
	const errors: string[] = [];
	parsePatterns(text).forEach((line, i) => {
		const error = validatePattern(line);
		if (error !== null) errors.push(`Line ${i + 1}: ${error}`);
	});
	return errors;
}
