/**
 * Dry run: a human-readable summary of a sync plan.
 *
 * {@link summarisePlan} turns the actions from `planSync` into groups a user
 * can check before a real sync (uploads, downloads, folder creations, case
 * renames, deletions to the trash per side, and conflicts with their reason)
 * plus counts. It is a pure function: it performs no I/O and changes nothing.
 * State-only actions (`link`, `forget`) change no files and are only counted.
 */

import type {
	ConflictAction,
	ConflictReason,
	DeleteAction,
	PlanAction,
	Side,
	TransferReason,
} from "./plan";

/** Identifies a group of the summary; also the display order. */
export type DryRunSectionId =
	| "upload"
	| "download"
	| "mkdir-local"
	| "mkdir-remote"
	| "rename-local"
	| "rename-remote"
	| "delete-local"
	| "delete-remote"
	| "conflict";

/** Display order of the sections. */
export const DRY_RUN_SECTION_IDS: readonly DryRunSectionId[] = [
	"upload",
	"download",
	"mkdir-local",
	"mkdir-remote",
	"rename-local",
	"rename-remote",
	"delete-local",
	"delete-remote",
	"conflict",
];

const SECTION_TITLES: Record<DryRunSectionId, string> = {
	upload: "Upload to remote",
	download: "Download to vault",
	"mkdir-local": "Create folders in vault",
	"mkdir-remote": "Create folders on remote",
	"rename-local": "Rename in vault (case only)",
	"rename-remote": "Rename on remote (case only)",
	"delete-local": "Move to vault trash",
	"delete-remote": "Move to remote trash",
	conflict: "Conflicts (keep both versions)",
};

/** One planned change, ready for display. */
export interface DryRunItem {
	/** The path the change applies to (the new path for a rename). */
	path: string;
	/** Short explanation, e.g. "new file" or the conflict reason. */
	detail?: string;
}

/** A group of planned changes of one kind. */
export interface DryRunSection {
	id: DryRunSectionId;
	title: string;
	/** Sorted by path. */
	items: DryRunItem[];
}

/** Result of {@link summarisePlan}. */
export interface DryRunSummary {
	/** Every section in {@link DRY_RUN_SECTION_IDS} order, empty ones included. */
	sections: DryRunSection[];
	/** Number of items per section. */
	counts: Record<DryRunSectionId, number>;
	/** Number of planned file and folder changes (all sections). */
	totalChanges: number;
	/** Files already identical on both sides that only get recorded. */
	linked: number;
	/** Sync records that are only dropped; no file changes. */
	forgotten: number;
}

const TRANSFER_DETAILS: Record<TransferReason, string> = {
	new: "new file",
	changed: "changed",
	restore: "restore (deleted on the other side)",
};

const CONFLICT_DETAILS: Record<ConflictReason, string> = {
	"both-changed": "changed on both sides",
	"first-sync": "on both sides, not synced before",
	"kind-mismatch": "file on one side, folder on the other",
	"name-collision": "name differs only in case or accents from another",
};

/** Summarises a plan from `planSync` for display; see the module docs. */
export function summarisePlan(plan: readonly PlanAction[]): DryRunSummary {
	const items = Object.fromEntries(
		DRY_RUN_SECTION_IDS.map((id) => [id, [] as DryRunItem[]]),
	) as Record<DryRunSectionId, DryRunItem[]>;
	let linked = 0;
	let forgotten = 0;

	for (const action of plan) {
		switch (action.type) {
			case "upload":
			case "download":
				items[action.type].push({
					path: action.path,
					detail: TRANSFER_DETAILS[action.reason],
				});
				break;
			case "mkdir":
				items[`mkdir-${action.side}`].push({ path: action.path });
				break;
			case "rename":
				items[`rename-${action.side}`].push({
					path: action.to,
					detail: `from ${action.from}`,
				});
				break;
			case "delete":
				items[`delete-${action.side}`].push({
					path: action.path,
					detail: deleteDetail(action),
				});
				break;
			case "conflict":
				items.conflict.push({
					path: action.path,
					detail: conflictDetail(action),
				});
				break;
			case "link":
				linked++;
				break;
			case "forget":
				forgotten++;
				break;
			default: {
				const unknown: never = action;
				throw new Error(
					`Dry run: unknown plan action ${JSON.stringify(unknown)}`,
				);
			}
		}
	}

	const sections = DRY_RUN_SECTION_IDS.map((id) => ({
		id,
		title: SECTION_TITLES[id],
		items: items[id].sort((a, b) => compare(a.path, b.path)),
	}));
	const counts = Object.fromEntries(
		sections.map((s) => [s.id, s.items.length]),
	) as Record<DryRunSectionId, number>;
	const totalChanges = sections.reduce((n, s) => n + s.items.length, 0);
	return { sections, counts, totalChanges, linked, forgotten };
}

/** One-line overview, e.g. "3 uploads, 1 download, 1 conflict". */
export function dryRunHeadline(summary: DryRunSummary): string {
	if (summary.totalChanges === 0)
		return "Nothing to sync: no files would change.";
	const c = summary.counts;
	const parts = [
		plural(c.upload, "upload"),
		plural(c.download, "download"),
		plural(
			c["mkdir-local"] + c["mkdir-remote"],
			"folder to create",
			"folders to create",
		),
		plural(c["rename-local"] + c["rename-remote"], "rename"),
		plural(
			c["delete-local"] + c["delete-remote"],
			"deletion to trash",
			"deletions to trash",
		),
		plural(c.conflict, "conflict"),
	].filter((p): p is string => p !== null);
	return `${parts.join(", ")}.`;
}

/** Plain-text rendering of the summary, e.g. for logs or copying. */
export function formatDryRunSummary(summary: DryRunSummary): string {
	const lines = [`Dry run: ${dryRunHeadline(summary)}`];
	for (const section of summary.sections) {
		if (section.items.length === 0) continue;
		lines.push("", `${section.title} (${section.items.length}):`);
		for (const item of section.items) {
			lines.push(
				item.detail ? `  ${item.path} (${item.detail})` : `  ${item.path}`,
			);
		}
	}
	return lines.join("\n");
}

/** The name of a side as shown to the user. */
export function sideLabel(side: Side): string {
	return side === "local" ? "vault" : "remote";
}

function deleteDetail(action: DeleteAction): string | undefined {
	if (action.onlyIfEmpty) return `${action.kind}, only if empty`;
	return action.kind === "folder" ? "folder" : undefined;
}

function conflictDetail(action: ConflictAction): string {
	const parts = [
		CONFLICT_DETAILS[action.reason],
		`${sideLabel(action.copySide)} version saved as conflict copy`,
	];
	if (action.mayBeIdentical) parts.push("may be identical, will be compared");
	return parts.join("; ");
}

function plural(n: number, one: string, many = `${one}s`): string | null {
	if (n === 0) return null;
	return `${n} ${n === 1 ? one : many}`;
}

function compare(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}
