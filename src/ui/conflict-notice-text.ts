/** Plain-text notice about new conflict copies (no Obsidian imports). */

/** How many conflict copy paths the notice lists before summarising. */
const MAX_LISTED = 5;

/**
 * The notice to show after a sync that created conflict copies, or `null`
 * when it created none.
 */
export function describeConflictCopies(
	copies: readonly string[],
): string | null {
	if (copies.length === 0) return null;
	const listed = copies.slice(0, MAX_LISTED).join("\n");
	const more =
		copies.length > MAX_LISTED
			? `\n…and ${copies.length - MAX_LISTED} more`
			: "";
	const heading =
		copies.length === 1
			? "Syncwell kept both versions of a conflicting file. New conflict copy:"
			: `Syncwell kept both versions of ${copies.length} conflicting files. New conflict copies:`;
	return `${heading}\n${listed}${more}`;
}
