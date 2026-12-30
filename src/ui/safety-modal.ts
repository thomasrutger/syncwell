import { type App, Modal } from "obsidian";
import type { SafetyTrip } from "../engine/safety";
import { describeChange, describeReason } from "./safety-modal-text";

/** At most this many affected files are listed; the rest are counted. */
const MAX_LISTED = 200;

/**
 * Asks the user to confirm a sync that tripped the safety brake, showing why
 * and which files would be deleted or overwritten. Closing the modal in any
 * other way than "Sync anyway" cancels.
 */
export class SafetyModal extends Modal {
	private confirmed = false;
	private resolve: ((confirmed: boolean) => void) | null = null;

	constructor(
		app: App,
		private readonly trip: SafetyTrip,
	) {
		super(app);
	}

	/** Opens the modal; resolves `true` on confirm, `false` otherwise. */
	ask(): Promise<boolean> {
		return new Promise((resolve) => {
			this.resolve = resolve;
			this.open();
		});
	}

	override onOpen(): void {
		const { contentEl } = this;
		this.titleEl.setText("Syncwell: confirm large sync");

		for (const reason of this.trip.reasons) {
			contentEl.createEl("p", { text: describeReason(reason) });
		}

		const { affected } = this.trip;
		if (affected.length > 0) {
			contentEl.createEl("p", { text: "Affected files:" });
			const list = contentEl.createEl("ul");
			list.setCssStyles({
				maxHeight: "40vh",
				overflowY: "auto",
				overflowWrap: "anywhere",
			});
			for (const change of affected.slice(0, MAX_LISTED)) {
				list.createEl("li", { text: describeChange(change) });
			}
			if (affected.length > MAX_LISTED) {
				list.createEl("li", {
					text: `…and ${affected.length - MAX_LISTED} more`,
				});
			}
		}

		contentEl.createEl("p", {
			text: "Deleted files go to the trash. Cancel to sync nothing.",
		});

		const buttons = contentEl.createDiv({ cls: "modal-button-container" });
		buttons
			.createEl("button", { text: "Cancel", cls: "mod-cta" })
			.addEventListener("click", () => this.close());
		buttons
			.createEl("button", { text: "Sync anyway", cls: "mod-warning" })
			.addEventListener("click", () => {
				this.confirmed = true;
				this.close();
			});
	}

	override onClose(): void {
		this.contentEl.empty();
		this.resolve?.(this.confirmed);
		this.resolve = null;
	}
}

/** Shows {@link SafetyModal} for `trip` and waits for the answer. */
export function confirmLargeSync(app: App, trip: SafetyTrip): Promise<boolean> {
	return new SafetyModal(app, trip).ask();
}
