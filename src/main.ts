import { Platform, Plugin } from "obsidian";
import {
	createDebouncedSaver,
	type DebouncedSaver,
	defaultDeviceName,
	defaultSettings,
	migrateSettings,
	SETTINGS_SAVE_DELAY_MS,
	type SyncwellSettings,
} from "./settings";
import { SyncwellSettingTab } from "./ui/settings-tab";

/** Called with the new settings after they were saved. */
export type SettingsListener = (settings: SyncwellSettings) => void;

export default class SyncwellPlugin extends Plugin {
	settings: SyncwellSettings = defaultSettings();
	private readonly settingsListeners = new Set<SettingsListener>();
	private readonly settingsSaver: DebouncedSaver = createDebouncedSaver(
		() => this.writeSettings(),
		SETTINGS_SAVE_DELAY_MS,
		(error) => console.error("Syncwell: could not save settings", error),
	);

	override async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new SyncwellSettingTab(this.app, this));
	}

	override onunload(): void {
		this.settingsListeners.clear();
		void this.flushSettings();
	}

	async loadSettings(): Promise<void> {
		const defaults = defaultSettings(defaultDeviceName(Platform));
		this.settings = migrateSettings(await this.loadData(), defaults);
	}

	/**
	 * Persists the settings now and notifies {@link onSettingsChange}
	 * listeners (after any save requested earlier).
	 */
	async saveSettings(): Promise<void> {
		this.settingsSaver.schedule();
		await this.settingsSaver.flush();
	}

	/**
	 * Saves the settings and notifies listeners once typing has paused
	 * ({@link SETTINGS_SAVE_DELAY_MS}), so each keystroke does not trigger a
	 * save.
	 */
	requestSaveSettings(): void {
		this.settingsSaver.schedule();
	}

	/** Runs a pending save requested with {@link requestSaveSettings}. */
	flushSettings(): Promise<void> {
		return this.settingsSaver.flush();
	}

	private async writeSettings(): Promise<void> {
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
