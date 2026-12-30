import { type App, Modal, Notice } from "obsidian";
import { formatLogEntry, type SyncLog } from "../sync-log";

/** Shows the {@link SyncLog}, newest entry last, and updates while open. */
export class SyncLogModal extends Modal {
	private unsubscribe: (() => void) | null = null;

	constructor(
		app: App,
		private readonly log: SyncLog,
	) {
		super(app);
	}

	override onOpen(): void {
		this.modalEl.addClass("syncwell-log-modal");
		this.titleEl.setText("Syncwell sync log");
		this.render();
		this.unsubscribe = this.log.onChange(() => this.render());
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		const { entries } = this.log;
		if (entries.length === 0) {
			contentEl.createEl("p", {
				text: "Nothing logged yet in this session.",
			});
		} else {
			const list = contentEl.createDiv({ cls: "syncwell-log" });
			for (const entry of entries) {
				list.createDiv({
					cls: `syncwell-log-entry syncwell-log-${entry.level}`,
					text: formatLogEntry(entry),
				});
			}
			list.scrollTop = list.scrollHeight;
		}

		const buttons = contentEl.createDiv({ cls: "modal-button-container" });
		if (entries.length > 0) {
			buttons
				.createEl("button", { text: "Copy" })
				.addEventListener("click", () => {
					void this.copy();
				});
			buttons
				.createEl("button", { text: "Clear" })
				.addEventListener("click", () => this.log.clear());
		}
		buttons
			.createEl("button", { cls: "mod-cta", text: "Close" })
			.addEventListener("click", () => this.close());
	}

	private async copy(): Promise<void> {
		try {
			if (!navigator.clipboard) throw new Error("Clipboard unavailable");
			await navigator.clipboard.writeText(this.log.format());
			new Notice("Sync log copied");
		} catch {
			new Notice("Could not copy to clipboard");
		}
	}

	override onClose(): void {
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.contentEl.empty();
	}
}
