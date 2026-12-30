/**
 * Syncwell's user settings: type, defaults and migration of the data stored
 * with Obsidian's `loadData`/`saveData` (no Obsidian imports, so it can be
 * unit tested).
 *
 * The data lives in `data.json` in Syncwell's plugin folder. It holds the
 * API token unencrypted; the ignore rules in `./engine/ignore` never sync
 * that folder.
 */

import type { KDriveConfig } from "./backends/kdrive/config";
import { DEFAULT_SAFETY_SETTINGS, type SafetySettings } from "./engine/safety";

/** Version of the stored settings format. */
export const SETTINGS_VERSION = 1;

/** Storage backends the user can choose from. */
export const BACKEND_IDS = ["kdrive"] as const;
export type BackendId = (typeof BACKEND_IDS)[number];

/** Display names of the backends. */
export const BACKEND_NAMES: Readonly<Record<BackendId, string>> = {
	kdrive: "Infomaniak kDrive",
};

/** Upper bound of the sync interval (one day). */
export const MAX_SYNC_INTERVAL_MINUTES = 24 * 60;

/** Maximum length of the device name. */
export const MAX_DEVICE_NAME_LENGTH = 40;

export interface SyncwellSettings {
	version: number;
	/** Selected storage backend. */
	backend: BackendId;
	/** kDrive settings; kept even when another backend is selected. */
	kdrive: KDriveConfig;
	/** Sync once when Obsidian starts. */
	syncOnStartup: boolean;
	/** Sync every this many minutes; `0` turns interval sync off. */
	syncIntervalMinutes: number;
	/** Sync a short while after files in the vault change. */
	syncOnFileChange: boolean;
	/** Safety brake thresholds (see `./engine/safety`). */
	safety: SafetySettings;
	/** User ignore patterns, one per line (see `./engine/ignore`). */
	ignorePatterns: string;
	/** Also sync the config folder (settings, plugins, themes). */
	syncConfigDir: boolean;
	/** Name of this device, used in conflict copy names. */
	deviceName: string;
}

/** Default settings; `deviceName` is usually from {@link defaultDeviceName}. */
export function defaultSettings(deviceName = "device"): SyncwellSettings {
	return {
		version: SETTINGS_VERSION,
		backend: "kdrive",
		kdrive: { driveId: "", token: "", remoteFolder: "" },
		syncOnStartup: false,
		syncIntervalMinutes: 0,
		syncOnFileChange: false,
		safety: { ...DEFAULT_SAFETY_SETTINGS },
		ignorePatterns: "",
		syncConfigDir: false,
		deviceName: sanitiseDeviceName(deviceName) || "device",
	};
}

/** Platform facts used to pick a default device name. */
export interface PlatformHint {
	isIosApp?: boolean;
	isAndroidApp?: boolean;
	isTablet?: boolean;
	isMacOS?: boolean;
	isWin?: boolean;
	isLinux?: boolean;
}

/** A readable default device name such as `iPhone` or `Windows`. */
export function defaultDeviceName(hint: PlatformHint): string {
	if (hint.isIosApp) return hint.isTablet ? "iPad" : "iPhone";
	if (hint.isAndroidApp) return hint.isTablet ? "Android-tablet" : "Android";
	if (hint.isMacOS) return "Mac";
	if (hint.isWin) return "Windows";
	if (hint.isLinux) return "Linux";
	return "device";
}

/**
 * Makes a device name safe for file names on all platforms: keeps letters,
 * digits, `_` and `-`, turns other runs of characters into `-`, and limits
 * the length. May return `""`.
 */
export function sanitiseDeviceName(name: string): string {
	return name
		.normalize("NFC")
		.replace(/[^\p{L}\p{N}_-]+/gu, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, MAX_DEVICE_NAME_LENGTH)
		.replace(/-+$/, "");
}

/**
 * Turns whatever `loadData()` returned into complete, valid settings.
 * Missing, unknown or invalid values fall back to the defaults; numbers are
 * clamped to their valid range. Never throws.
 * @param defaults Defaults for missing values (see {@link defaultSettings}).
 */
export function migrateSettings(
	data: unknown,
	defaults: SyncwellSettings = defaultSettings(),
): SyncwellSettings {
	const raw = isRecord(data) ? data : {};
	const kdrive = isRecord(raw.kdrive) ? raw.kdrive : {};
	const safety = isRecord(raw.safety) ? raw.safety : {};
	const d = defaults;
	const backend = BACKEND_IDS.find((id) => id === raw.backend) ?? d.backend;
	const deviceName =
		typeof raw.deviceName === "string"
			? sanitiseDeviceName(raw.deviceName)
			: "";
	return {
		version: SETTINGS_VERSION,
		backend,
		kdrive: {
			driveId: str(kdrive.driveId, d.kdrive.driveId).trim(),
			token: str(kdrive.token, d.kdrive.token).trim(),
			remoteFolder: str(kdrive.remoteFolder, d.kdrive.remoteFolder).trim(),
		},
		syncOnStartup: bool(raw.syncOnStartup, d.syncOnStartup),
		syncIntervalMinutes: int(
			raw.syncIntervalMinutes,
			d.syncIntervalMinutes,
			MAX_SYNC_INTERVAL_MINUTES,
		),
		syncOnFileChange: bool(raw.syncOnFileChange, d.syncOnFileChange),
		safety: {
			enabled: bool(safety.enabled, d.safety.enabled),
			maxFiles: int(safety.maxFiles, d.safety.maxFiles),
			maxPercent: int(safety.maxPercent, d.safety.maxPercent, 100),
			minFilesForPercent: int(
				safety.minFilesForPercent,
				d.safety.minFilesForPercent,
			),
			checkEmptySide: bool(safety.checkEmptySide, d.safety.checkEmptySide),
		},
		ignorePatterns: str(raw.ignorePatterns, d.ignorePatterns),
		syncConfigDir: bool(raw.syncConfigDir, d.syncConfigDir),
		deviceName: deviceName || d.deviceName,
	};
}

/**
 * Parses a non-negative whole number typed in the settings, or returns
 * `null` if the text is not one (or exceeds `max`).
 */
export function parseNonNegativeInt(
	text: string,
	max = Number.MAX_SAFE_INTEGER,
): number | null {
	const trimmed = text.trim();
	if (!/^\d+$/.test(trimmed)) return null;
	const value = Number(trimmed);
	return value <= max ? value : null;
}

/** Delay before settings typed in the settings tab are saved. */
export const SETTINGS_SAVE_DELAY_MS = 500;

/** Coalesces frequent save requests into one save after a quiet period. */
export interface DebouncedSaver {
	/** Requests a save; it runs `delayMs` after the last request. */
	schedule(): void;
	/** Runs a pending save now; resolves when no save is pending or running. */
	flush(): Promise<void>;
}

/**
 * Creates a {@link DebouncedSaver} around `save`. Errors from a scheduled
 * save go to `onError`; errors from a save run by `flush` are thrown.
 */
export function createDebouncedSaver(
	save: () => Promise<void>,
	delayMs: number,
	onError: (error: unknown) => void,
): DebouncedSaver {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let running: Promise<void> = Promise.resolve();
	const run = (): Promise<void> => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
		running = running.then(save, save);
		return running;
	};
	return {
		schedule() {
			if (timer !== null) clearTimeout(timer);
			timer = setTimeout(() => {
				run().catch(onError);
			}, delayMs);
		},
		async flush() {
			if (timer !== null) {
				await run();
			} else {
				await running.catch(() => {});
			}
		},
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown, fallback: string): string {
	return typeof value === "string" ? value : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function int(
	value: unknown,
	fallback: number,
	max = Number.MAX_SAFE_INTEGER,
): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(Math.max(Math.floor(value), 0), max);
}
