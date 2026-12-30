/**
 * Texts for the status bar, notices and the sync log (no Obsidian imports,
 * so they can be unit tested).
 */

import type { SyncTrigger } from "../engine/scheduler";
import type { SyncResult } from "../engine/sync";

/** What the status bar shows. */
export type SyncStatus =
	| { state: "idle"; lastSync: number | null }
	| { state: "needs-setup" }
	/** `total` is `null` while listing and planning. */
	| { state: "syncing"; done: number; total: number | null }
	| { state: "waiting"; lastSync: number | null }
	| { state: "error"; message: string; lastSync: number | null };

export type ResultLevel = "info" | "warn" | "error";

/** A one-line outcome of a sync run. */
export interface ResultSummary {
	level: ResultLevel;
	message: string;
	/** Whether any file or folder changed. */
	changed: boolean;
}

/** The status bar text, e.g. "Syncwell: synced 14:02". */
export function statusBarText(status: SyncStatus): string {
	switch (status.state) {
		case "idle":
			return status.lastSync === null
				? "Syncwell: not synced yet"
				: `Syncwell: synced ${formatTime(status.lastSync)}`;
		case "needs-setup":
			return "Syncwell: set up in settings";
		case "syncing":
			return status.total === null || status.total === 0
				? "Syncwell: checking…"
				: `Syncwell: syncing ${status.done}/${status.total}`;
		case "waiting":
			return "Syncwell: waiting for confirmation";
		case "error":
			return "Syncwell: sync failed";
	}
}

/** The status bar tooltip, with details such as the error message. */
export function statusBarTooltip(status: SyncStatus): string {
	const last =
		"lastSync" in status && status.lastSync !== null
			? `Last sync: ${formatDateTime(status.lastSync)}.`
			: "No sync yet.";
	switch (status.state) {
		case "error":
			return `${status.message}\n${last}\nClick to open the sync log.`;
		case "needs-setup":
			return "Enter your kDrive details in Syncwell's settings.";
		default:
			return `${last}\nClick to open the sync log.`;
	}
}

/** Summarises a sync run for the log and notices. */
export function summariseResult(result: SyncResult): ResultSummary {
	const { execution } = result;
	if (execution === null) {
		return {
			level: "info",
			message: "Sync cancelled; nothing was changed.",
			changed: false,
		};
	}
	const c = execution.completed;
	const parts = [
		count(c.upload, "uploaded"),
		count(c.download, "downloaded"),
		count(c.rename, "renamed"),
		count(c.mkdir, "folder created", "folders created"),
		count(c.delete, "moved to trash"),
		count(c.conflict, "conflict resolved", "conflicts resolved"),
	].filter((p): p is string => p !== null);
	const changed = parts.length > 0;
	const problems = [
		count(execution.failed.length, "failed (retried next sync)"),
		count(
			execution.pendingConflicts.length,
			"conflict pending",
			"conflicts pending",
		),
	].filter((p): p is string => p !== null);

	let message = changed ? `Synced: ${parts.join(", ")}.` : "Up to date.";
	if (problems.length > 0) message += ` ${capitalise(problems.join(", "))}.`;
	if (execution.aborted) {
		return {
			level: "error",
			message: `Sync stopped: ${errorMessage(execution.aborted.error)} ${message}`,
			changed,
		};
	}
	return { level: problems.length > 0 ? "warn" : "info", message, changed };
}

/** A readable message for any thrown value. */
export function errorMessage(error: unknown): string {
	if (error instanceof Error && error.message) return error.message;
	if (typeof error === "string" && error) return error;
	return "Unknown error.";
}

/**
 * Whether to show a notice for a finished run. Manual syncs always get one;
 * automatic ones only on mobile (which has no status bar), and only when
 * something changed or went wrong.
 */
export function shouldNotify(
	trigger: SyncTrigger,
	summary: Pick<ResultSummary, "level" | "changed">,
	isMobile: boolean,
): boolean {
	if (trigger === "manual" || trigger === "dry-run") return true;
	return isMobile && (summary.level !== "info" || summary.changed);
}

/** Describes a trigger for the log. */
export function triggerLabel(trigger: SyncTrigger): string {
	switch (trigger) {
		case "manual":
			return "manual sync";
		case "dry-run":
			return "dry run";
		case "startup":
			return "startup sync";
		case "interval":
			return "interval sync";
		case "file-change":
			return "sync after file changes";
	}
}

function count(
	n: number,
	singular: string,
	pluralText?: string,
): string | null {
	if (n === 0) return null;
	return `${n} ${n === 1 ? singular : (pluralText ?? singular)}`;
}

function capitalise(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

const pad = (n: number) => String(n).padStart(2, "0");

function formatTime(time: number): string {
	const d = new Date(time);
	return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDateTime(time: number): string {
	const d = new Date(time);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${formatTime(time)}`;
}
