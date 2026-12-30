import {
	type App,
	Notice,
	type Plugin,
	PluginSettingTab,
	Setting,
	type TextComponent,
} from "obsidian";
import { createKDriveConnection } from "../backends/kdrive";
import { defaultIgnorePatterns } from "../engine/ignore";
import {
	BACKEND_IDS,
	BACKEND_NAMES,
	type BackendId,
	MAX_SYNC_INTERVAL_MINUTES,
	parseNonNegativeInt,
	type SyncwellSettings,
	sanitiseDeviceName,
} from "../settings";
import {
	connectionErrorMessage,
	connectionOkMessage,
	ignorePatternErrors,
} from "./settings-tab-text";

/** What the settings tab needs from the plugin. */
export interface SettingsHost extends Plugin {
	settings: SyncwellSettings;
	/** Persists the settings now and notifies settings-change listeners. */
	saveSettings(): Promise<void>;
	/** Like {@link saveSettings}, but debounced for typing. */
	requestSaveSettings(): void;
	/** Runs a pending debounced save. */
	flushSettings(): Promise<void>;
}

const TARGET_CHANGE_WARNING =
	"Changing this makes the next sync a first sync: files that differ are kept as both versions and nothing is deleted. Run a dry run first.";

/** Syncwell's tab under Settings → Community plugins. */
export class SyncwellSettingTab extends PluginSettingTab {
	private testing = false;
	/** Applies target fields that were edited but not yet committed. */
	private pendingCommits: (() => Promise<void>)[] = [];

	constructor(
		app: App,
		private readonly host: SettingsHost,
	) {
		super(app, host);
	}

	override display(): void {
		const { containerEl } = this;
		containerEl.empty();
		this.pendingCommits = [];
		const settings = this.host.settings;

		new Setting(containerEl).setName("Storage").setHeading();
		new Setting(containerEl)
			.setName("Backend")
			.setDesc("Where your vault is synced to.")
			.addDropdown((dropdown) => {
				for (const id of BACKEND_IDS) dropdown.addOption(id, BACKEND_NAMES[id]);
				dropdown.setValue(settings.backend).onChange(async (value) => {
					await this.commitPending();
					settings.backend = value as BackendId;
					await this.host.saveSettings();
					this.display();
				});
			});
		if (settings.backend === "kdrive") this.displayKDrive(containerEl);

		new Setting(containerEl).setName("Sync").setHeading();
		new Setting(containerEl)
			.setName("Sync on startup")
			.setDesc("Sync once when Obsidian starts.")
			.addToggle((toggle) =>
				toggle.setValue(settings.syncOnStartup).onChange(async (value) => {
					settings.syncOnStartup = value;
					await this.host.saveSettings();
				}),
			);
		this.numberSetting(
			containerEl,
			"Sync interval (minutes)",
			"Sync automatically every this many minutes. 0 turns it off.",
			() => settings.syncIntervalMinutes,
			(value) => {
				settings.syncIntervalMinutes = value;
			},
			MAX_SYNC_INTERVAL_MINUTES,
		);
		new Setting(containerEl)
			.setName("Sync on file changes")
			.setDesc("Sync automatically a short while after you stop editing files.")
			.addToggle((toggle) =>
				toggle.setValue(settings.syncOnFileChange).onChange(async (value) => {
					settings.syncOnFileChange = value;
					await this.host.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName("Device name")
			.setDesc(
				"Used in the names of conflict copies (note.conflict-<device>-<date>.md). Letters, digits, - and _ only.",
			)
			.addText((text) =>
				text.setValue(settings.deviceName).onChange((value) => {
					const name = sanitiseDeviceName(value);
					const valid = name !== "" && name === value.trim();
					text.inputEl.toggleClass("syncwell-invalid", !valid);
					if (name !== "") {
						settings.deviceName = name;
						this.host.requestSaveSettings();
					}
				}),
			);

		new Setting(containerEl).setName("Safety brake").setHeading();
		new Setting(containerEl)
			.setName("Ask before large changes")
			.setDesc(
				"Stop and ask before a sync deletes or overwrites more files than the limits below, or when one side suddenly appears empty.",
			)
			.addToggle((toggle) =>
				toggle.setValue(settings.safety.enabled).onChange(async (value) => {
					settings.safety.enabled = value;
					await this.host.saveSettings();
				}),
			);
		this.numberSetting(
			containerEl,
			"Maximum files",
			"Ask when more files than this would be deleted or overwritten. 0 turns this limit off.",
			() => settings.safety.maxFiles,
			(value) => {
				settings.safety.maxFiles = value;
			},
		);
		this.numberSetting(
			containerEl,
			"Maximum percentage",
			"Ask when more than this percentage of the synced files would be deleted or overwritten. 0 turns this limit off.",
			() => settings.safety.maxPercent,
			(value) => {
				settings.safety.maxPercent = value;
			},
			100,
		);
		this.numberSetting(
			containerEl,
			"Minimum files for percentage",
			"Apply the percentage limit only when at least this many files are affected. 0 always applies it.",
			() => settings.safety.minFilesForPercent,
			(value) => {
				settings.safety.minFilesForPercent = value;
			},
		);

		new Setting(containerEl).setName("Ignore rules").setHeading();
		new Setting(containerEl)
			.setName("Sync the config folder")
			.setDesc(
				`Also sync ${this.app.vault.configDir} (settings, plugins, themes). Workspace files and Syncwell's own settings are never synced.`,
			)
			.addToggle((toggle) =>
				toggle.setValue(settings.syncConfigDir).onChange(async (value) => {
					settings.syncConfigDir = value;
					await this.host.saveSettings();
				}),
			);
		const ignoreSetting = new Setting(containerEl)
			.setName("Ignore patterns")
			.setDesc(
				`One pattern per line, .gitignore syntax; !pattern re-includes. Always ignored: ${defaultIgnorePatterns(this.app.vault.configDir).join(", ")}.`,
			);
		const ignoreErrors = containerEl.createDiv({
			cls: "syncwell-settings-error",
		});
		ignoreSetting.addTextArea((area) => {
			area.inputEl.rows = 6;
			area.inputEl.addClass("syncwell-ignore-patterns");
			area.setPlaceholder("Private/\n*.tmp").setValue(settings.ignorePatterns);
			const showErrors = (value: string): string[] => {
				const errors = ignorePatternErrors(value);
				ignoreErrors.setText(errors.join("\n"));
				return errors;
			};
			showErrors(settings.ignorePatterns);
			area.onChange((value) => {
				if (showErrors(value).length === 0) {
					settings.ignorePatterns = value;
					this.host.requestSaveSettings();
				}
			});
		});
	}

	override hide(): void {
		this.commitPending()
			.then(() => this.host.flushSettings())
			.catch(logSaveError);
		super.hide();
	}

	private async commitPending(): Promise<void> {
		await Promise.all(this.pendingCommits.map((commit) => commit()));
	}

	/**
	 * A text field for a sync target value. It is applied when the field is
	 * committed (blur/enter) or the tab closes, never per keystroke, so a sync
	 * never sees a half-typed target.
	 */
	private targetText(
		setting: Setting,
		get: () => string,
		set: (value: string) => void,
		configure: (text: TextComponent) => void = () => {},
	): void {
		setting.addText((text) => {
			configure(text);
			text.setValue(get());
			const commit = async (): Promise<void> => {
				const value = text.getValue().trim();
				if (value === get()) return;
				set(value);
				await this.host.saveSettings();
			};
			text.inputEl.addEventListener("change", () => {
				commit().catch(logSaveError);
			});
			this.pendingCommits.push(commit);
		});
	}

	private displayKDrive(containerEl: HTMLElement): void {
		const kdrive = this.host.settings.kdrive;
		containerEl.createEl("p", {
			cls: "setting-item-description",
			text: "Your API token is stored unencrypted in this vault's plugin folder (data.json). Syncwell never syncs that file.",
		});
		this.targetText(
			new Setting(containerEl)
				.setName("kDrive ID")
				.setDesc(
					`The number after /drive/ in the kDrive web address. ${TARGET_CHANGE_WARNING}`,
				),
			() => kdrive.driveId,
			(value) => {
				kdrive.driveId = value;
			},
			(text) => {
				text.inputEl.inputMode = "numeric";
				text.setPlaceholder("123456");
			},
		);
		this.targetText(
			new Setting(containerEl)
				.setName("API token")
				.setDesc(
					"An Infomaniak API token with the kDrive scope (Infomaniak Manager → Profile → Developer → API tokens).",
				),
			() => kdrive.token,
			(value) => {
				kdrive.token = value;
			},
			(text) => {
				text.inputEl.type = "password";
				text.inputEl.autocomplete = "off";
			},
		);
		this.targetText(
			new Setting(containerEl)
				.setName("Remote folder")
				.setDesc(
					`Folder on kDrive to sync this vault with. ${TARGET_CHANGE_WARNING}`,
				),
			() => kdrive.remoteFolder,
			(value) => {
				kdrive.remoteFolder = value;
			},
			(text) => text.setPlaceholder("/Private/notes"),
		);
		new Setting(containerEl)
			.setName("Test connection")
			.setDesc(
				"Check the kDrive ID, the token and the remote folder. Create folder also creates the remote folder if it is missing.",
			)
			.addButton((button) =>
				button
					.setButtonText("Test connection")
					.setCta()
					.onClick(() => this.testConnection(false)),
			)
			.addButton((button) =>
				button
					.setButtonText("Create folder")
					.onClick(() => this.testConnection(true)),
			);
	}

	private async testConnection(createFolder: boolean): Promise<void> {
		if (this.testing) return;
		this.testing = true;
		const notice = new Notice("Syncwell: testing the kDrive connection…", 0);
		try {
			await this.commitPending();
			const kdrive = { ...this.host.settings.kdrive };
			await createKDriveConnection(kdrive).checkConnection({ createFolder });
			notice.hide();
			new Notice(connectionOkMessage(kdrive.remoteFolder, createFolder));
		} catch (error) {
			notice.hide();
			new Notice(connectionErrorMessage(error), 10000);
		} finally {
			this.testing = false;
		}
	}

	/** A text field for a whole number ≥ 0; invalid input is not saved. */
	private numberSetting(
		containerEl: HTMLElement,
		name: string,
		desc: string,
		get: () => number,
		set: (value: number) => void,
		max?: number,
	): void {
		new Setting(containerEl)
			.setName(name)
			.setDesc(desc)
			.addText((text: TextComponent) => {
				text.inputEl.type = "number";
				text.inputEl.min = "0";
				if (max !== undefined) text.inputEl.max = String(max);
				text.setValue(String(get())).onChange((value) => {
					const parsed = parseNonNegativeInt(value, max);
					text.inputEl.toggleClass("syncwell-invalid", parsed === null);
					if (parsed !== null) {
						set(parsed);
						this.host.requestSaveSettings();
					}
				});
			});
	}
}

function logSaveError(error: unknown): void {
	console.error("Syncwell: could not save settings", error);
}
