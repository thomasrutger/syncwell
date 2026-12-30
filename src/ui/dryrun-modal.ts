import { type App, Modal, Notice } from "obsidian";
import {
	type DryRunSummary,
	dryRunHeadline,
	formatDryRunSummary,
} from "../engine/dryrun";

/** Items rendered per section; the rest is summarised to keep mobile fast. */
const MAX_ITEMS_PER_SECTION = 500;

/**
 * Shows a {@link DryRunSummary}: what a sync would do, grouped by kind. It
 * only displays the summary it is given; it changes nothing and makes no
 * network calls.
 */
export class DryRunModal extends Modal {
	constructor(
		app: App,
		private readonly summary: DryRunSummary,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl, titleEl, modalEl } = this;
		modalEl.addClass("syncwell-dryrun-modal");
		titleEl.setText("Syncwell dry run");
		contentEl.empty();

		contentEl.createEl("p", { text: dryRunHeadline(this.summary) });
		contentEl.createEl("p", {
			cls: "syncwell-dryrun-note",
			text: "Nothing has been changed. Deletions go to the trash; conflicts keep both versions.",
		});

		const list = contentEl.createDiv({ cls: "syncwell-dryrun-sections" });
		for (const section of this.summary.sections) {
			if (section.items.length === 0) continue;
			const details = list.createEl("details", {
				cls: `syncwell-dryrun-section syncwell-dryrun-${section.id}`,
			});
			details.open = true;
			details.createEl("summary", {
				text: `${section.title} (${section.items.length})`,
			});
			const ul = details.createEl("ul");
			for (const item of section.items.slice(0, MAX_ITEMS_PER_SECTION)) {
				const li = ul.createEl("li");
				li.createSpan({ cls: "syncwell-dryrun-path", text: item.path });
				if (item.detail) {
					li.createSpan({ cls: "syncwell-dryrun-detail", text: item.detail });
				}
			}
			const hidden = section.items.length - MAX_ITEMS_PER_SECTION;
			if (hidden > 0) {
				ul.createEl("li", {
					cls: "syncwell-dryrun-detail",
					text: `…and ${hidden} more`,
				});
			}
		}

		const buttons = contentEl.createDiv({ cls: "modal-button-container" });
		if (this.summary.totalChanges > 0) {
			const copy = buttons.createEl("button", { text: "Copy as text" });
			copy.addEventListener("click", () => {
				void this.copySummary();
			});
		}
		const close = buttons.createEl("button", { cls: "mod-cta", text: "Close" });
		close.addEventListener("click", () => this.close());
	}

	private async copySummary(): Promise<void> {
		try {
			if (!navigator.clipboard) throw new Error("Clipboard unavailable");
			await navigator.clipboard.writeText(formatDryRunSummary(this.summary));
			new Notice("Dry run copied");
		} catch {
			new Notice("Could not copy to clipboard");
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
