/** Plain-text descriptions for the safety brake modal (no Obsidian imports). */

import type { AffectedChange, SafetyReason } from "../engine/safety";

/** One sentence explaining why the brake tripped. */
export function describeReason(reason: SafetyReason): string {
	if (reason.type === "empty-side") {
		const side =
			reason.side === "local" ? "The local vault" : "The remote folder";
		const other = reason.side === "local" ? "remote folder" : "local vault";
		const holds =
			reason.sideFiles === 0
				? "is empty"
				: `holds only ${plural(reason.sideFiles, "file")}`;
		return `${side} ${holds}, while the ${other} holds ${plural(reason.otherFiles, "file")} and the last sync recorded ${plural(reason.stateFiles, "file")}.`;
	}
	const parts: string[] = [];
	if (reason.deletions > 0) {
		parts.push(`delete ${plural(reason.deletions, "file")} (to the trash)`);
	}
	if (reason.overwrites > 0) {
		parts.push(`overwrite ${plural(reason.overwrites, "file")}`);
	}
	const limits: string[] = [];
	if (reason.maxFiles > 0) limits.push(`${plural(reason.maxFiles, "file")}`);
	if (reason.maxPercent > 0) {
		limits.push(
			`${reason.maxPercent}% of ${plural(reason.total, "synced file")}`,
		);
	}
	return `This sync would ${parts.join(" and ")}, more than the limit of ${limits.join(" or ")}.`;
}

/** One line per affected file, e.g. `Delete locally: notes/a.md`. */
export function describeChange(change: AffectedChange): string {
	const verb = change.change === "delete" ? "Delete" : "Overwrite";
	const where = change.side === "local" ? "locally" : "remotely";
	return `${verb} ${where}: ${change.path}`;
}

function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? "" : "s"}`;
}
