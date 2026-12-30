import { Platform, Plugin } from "obsidian";
import {
	defaultDeviceName,
	defaultSettings,
	migrateSettings,
	type SyncwellSettings,
} from "./settings";
import { SyncwellSettingTab } from "./ui/settings-tab";

/** Called with the new settings after they were saved. */
export type SettingsListener = (settings: SyncwellSettings) => void;

export default class SyncwellPlugin extends Plugin {
	settings: SyncwellSettings = defaultSettings();
	private readonly settingsListeners = new Set<SettingsListener>();

	override async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new SyncwellSettingTab(this.app, this));
	}

	override onunload(): void {
		this.settingsListeners.clear();
	}

	async loadSettings(): Promise<void> {
		const defaults = defaultSettings(defaultDeviceName(Platform));
		this.settings = migrateSettings(await this.loadData(), defaults);
	}

	/** Persists the settings and notifies {@link onSettingsChange} listeners. */
	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		for (const listener of this.settingsListeners) {
			try {
				listener(this.settings);
			} catch (error) {
				console.error("Syncwell: settings listener failed", error);
			}
		}
	}

	/**
	 * Registers a listener for saved settings changes (e.g. to reschedule
	 * interval sync). Returns a function that removes it.
	 */
	onSettingsChange(listener: SettingsListener): () => void {
		this.settingsListeners.add(listener);
		return () => this.settingsListeners.delete(listener);
	}
}
