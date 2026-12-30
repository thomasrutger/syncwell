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
	/** Persists the settings and notifies settings-change listeners. */
	saveSettings(): Promise<void>;
}

/** Syncwell's tab under Settings → Community plugins. */
export class SyncwellSettingTab extends PluginSettingTab {
	private testing = false;

	constructor(
		app: App,
		private readonly host: SettingsHost,
	) {
		super(app, host);
	}

	override display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const settings = this.host.settings;

		new Setting(containerEl).setName("Storage").setHeading();
		new Setting(containerEl)
			.setName("Backend")
			.setDesc("Where your vault is synced to.")
			.addDropdown((dropdown) => {
				for (const id of BACKEND_IDS) dropdown.addOption(id, BACKEND_NAMES[id]);
				dropdown.setValue(settings.backend).onChange(async (value) => {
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
			.setName("Device name")
			.setDesc(
				"Used in the names of conflict copies (note.conflict-<device>-<date>.md). Letters, digits, - and _ only.",
			)
			.addText((text) =>
				text.setValue(settings.deviceName).onChange(async (value) => {
					const name = sanitiseDeviceName(value);
					const valid = name !== "" && name === value.trim();
					text.inputEl.toggleClass("syncwell-invalid", !valid);
					if (name !== "") {
						settings.deviceName = name;
						await this.host.saveSettings();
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
			area.onChange(async (value) => {
				if (showErrors(value).length === 0) {
					settings.ignorePatterns = value;
					await this.host.saveSettings();
				}
			});
		});
	}

	private displayKDrive(containerEl: HTMLElement): void {
		const kdrive = this.host.settings.kdrive;
		containerEl.createEl("p", {
			cls: "setting-item-description",
			text: "Your API token is stored unencrypted in this vault's plugin folder (data.json). Syncwell never syncs that file.",
		});
		new Setting(containerEl)
			.setName("kDrive ID")
			.setDesc("The number after /drive/ in the kDrive web address.")
			.addText((text) => {
				text.inputEl.inputMode = "numeric";
				text
					.setPlaceholder("123456")
					.setValue(kdrive.driveId)
					.onChange(async (value) => {
						kdrive.driveId = value.trim();
						await this.host.saveSettings();
					});
			});
		new Setting(containerEl)
			.setName("API token")
			.setDesc(
				"An Infomaniak API token with the kDrive scope (Infomaniak Manager → Profile → Developer → API tokens).",
			)
			.addText((text) => {
				text.inputEl.type = "password";
				text.inputEl.autocomplete = "off";
				text.setValue(kdrive.token).onChange(async (value) => {
					kdrive.token = value.trim();
					await this.host.saveSettings();
				});
			});
		new Setting(containerEl)
			.setName("Remote folder")
			.setDesc("Folder on kDrive to sync this vault with.")
			.addText((text) =>
				text
					.setPlaceholder("/Private/notes")
					.setValue(kdrive.remoteFolder)
					.onChange(async (value) => {
						kdrive.remoteFolder = value.trim();
						await this.host.saveSettings();
					}),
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
		const kdrive = { ...this.host.settings.kdrive };
		const notice = new Notice("Syncwell: testing the kDrive connection…", 0);
		try {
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
				text.setValue(String(get())).onChange(async (value) => {
					const parsed = parseNonNegativeInt(value, max);
					text.inputEl.toggleClass("syncwell-invalid", parsed === null);
					if (parsed !== null) {
						set(parsed);
						await this.host.saveSettings();
					}
				});
			});
	}
}
