import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SAFETY_SETTINGS } from "./engine/safety";
import {
	createDebouncedSaver,
	defaultDeviceName,
	defaultSettings,
	migrateSettings,
	parseNonNegativeInt,
	SETTINGS_VERSION,
	sanitiseDeviceName,
} from "./settings";

describe("defaultSettings", () => {
	it("uses kDrive, no automatic sync and the default safety brake", () => {
		const settings = defaultSettings("Mac");
		expect(settings).toMatchObject({
			version: SETTINGS_VERSION,
			backend: "kdrive",
			kdrive: { driveId: "", token: "", remoteFolder: "" },
			syncOnStartup: false,
			syncIntervalMinutes: 0,
			syncOnFileChange: false,
			ignorePatterns: "",
			syncConfigDir: false,
			deviceName: "Mac",
		});
		expect(settings.safety).toEqual(DEFAULT_SAFETY_SETTINGS);
	});

	it("returns independent copies", () => {
		const a = defaultSettings();
		a.safety.maxFiles = 99;
		a.kdrive.token = "x";
		expect(defaultSettings().safety.maxFiles).toBe(10);
		expect(defaultSettings().kdrive.token).toBe("");
	});
});

describe("defaultDeviceName", () => {
	it("names the platform", () => {
		expect(defaultDeviceName({ isIosApp: true, isMacOS: true })).toBe("iPhone");
		expect(defaultDeviceName({ isIosApp: true, isTablet: true })).toBe("iPad");
		expect(defaultDeviceName({ isAndroidApp: true, isLinux: true })).toBe(
			"Android",
		);
		expect(defaultDeviceName({ isWin: true })).toBe("Windows");
		expect(defaultDeviceName({})).toBe("device");
	});
});

describe("sanitiseDeviceName", () => {
	it("keeps file-name-safe characters only", () => {
		expect(sanitiseDeviceName("  Thomas's  Pixel/7 ")).toBe("Thomas-s-Pixel-7");
		expect(sanitiseDeviceName("Café_1")).toBe("Café_1");
		expect(sanitiseDeviceName("../:*?")).toBe("");
		expect(sanitiseDeviceName("a".repeat(100))).toHaveLength(40);
	});
});

describe("migrateSettings", () => {
	const defaults = defaultSettings("Linux");

	it("returns the defaults for missing or malformed data", () => {
		for (const data of [null, undefined, "x", 42, [], {}]) {
			expect(migrateSettings(data, defaults)).toEqual(defaults);
		}
	});

	it("keeps valid stored values and fills in missing ones", () => {
		const settings = migrateSettings(
			{
				kdrive: { driveId: " 123 ", token: "secret\n" },
				syncIntervalMinutes: 15,
				syncOnFileChange: true,
				safety: { maxFiles: 0 },
				ignorePatterns: "Private/\n*.tmp",
				deviceName: "laptop",
			},
			defaults,
		);
		expect(settings.kdrive).toEqual({
			driveId: "123",
			token: "secret",
			remoteFolder: "",
		});
		expect(settings.syncIntervalMinutes).toBe(15);
		expect(settings.syncOnFileChange).toBe(true);
		expect(settings.safety).toEqual({
			...DEFAULT_SAFETY_SETTINGS,
			maxFiles: 0,
		});
		expect(settings.ignorePatterns).toBe("Private/\n*.tmp");
		expect(settings.deviceName).toBe("laptop");
		expect(settings.syncOnStartup).toBe(false);
	});

	it("replaces invalid values with defaults and clamps numbers", () => {
		const settings = migrateSettings(
			{
				version: 0,
				backend: "dropbox",
				kdrive: "nope",
				syncOnStartup: "yes",
				syncIntervalMinutes: 99999,
				syncOnFileChange: "on",
				safety: {
					enabled: 1,
					maxFiles: -3,
					maxPercent: 250,
					minFilesForPercent: Number.NaN,
				},
				deviceName: "///",
				extra: "dropped",
			},
			defaults,
		);
		expect(settings).toEqual({
			...defaults,
			syncIntervalMinutes: 1440,
			safety: { ...DEFAULT_SAFETY_SETTINGS, maxFiles: 0, maxPercent: 100 },
		});
	});

	it("is stable: migrating saved settings changes nothing", () => {
		const saved = migrateSettings({ syncOnStartup: true }, defaults);
		expect(
			migrateSettings(JSON.parse(JSON.stringify(saved)), defaults),
		).toEqual(saved);
	});
});

describe("parseNonNegativeInt", () => {
	it("accepts whole numbers within range only", () => {
		expect(parseNonNegativeInt(" 0 ")).toBe(0);
		expect(parseNonNegativeInt("15")).toBe(15);
		expect(parseNonNegativeInt("101", 100)).toBeNull();
		for (const text of ["", "-1", "1.5", "1e3", "abc"]) {
			expect(parseNonNegativeInt(text)).toBeNull();
		}
	});
});

describe("createDebouncedSaver", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("saves once after requests stop", async () => {
		vi.useFakeTimers();
		const save = vi.fn(async () => {});
		const saver = createDebouncedSaver(save, 500, () => {});
		saver.schedule();
		await vi.advanceTimersByTimeAsync(400);
		saver.schedule();
		await vi.advanceTimersByTimeAsync(400);
		expect(save).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(100);
		expect(save).toHaveBeenCalledTimes(1);
	});

	it("flush runs a pending save at once and nothing later", async () => {
		vi.useFakeTimers();
		const save = vi.fn(async () => {});
		const saver = createDebouncedSaver(save, 500, () => {});
		await saver.flush();
		expect(save).not.toHaveBeenCalled();
		saver.schedule();
		await saver.flush();
		expect(save).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1000);
		expect(save).toHaveBeenCalledTimes(1);
	});

	it("reports errors of scheduled saves and keeps working", async () => {
		vi.useFakeTimers();
		const onError = vi.fn();
		const save = vi
			.fn<() => Promise<void>>()
			.mockRejectedValueOnce(new Error("disk full"))
			.mockResolvedValue();
		const saver = createDebouncedSaver(save, 500, onError);
		saver.schedule();
		await vi.advanceTimersByTimeAsync(500);
		expect(onError).toHaveBeenCalledOnce();
		saver.schedule();
		await saver.flush();
		expect(save).toHaveBeenCalledTimes(2);
	});
});
