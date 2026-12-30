/**
 * Decides when to sync: manually, once at startup, every N minutes, and a
 * while after files change. Runs never overlap: a trigger that fires while
 * a sync is running is dropped (a file change is remembered and synced
 * after the run; this includes the run's own local writes, so a sync that
 * changed vault files is followed by one more, normally empty, sync). No
 * Obsidian imports, so it can be unit tested.
 */

/** What started a sync (a dry run is started manually too). */
export type SyncTrigger =
	"manual" | "dry-run" | "startup" | "interval" | "file-change";

/** The settings that drive the automatic triggers. */
export interface SchedulerSettings {
	syncOnStartup: boolean;
	/** `0` turns interval sync off. */
	syncIntervalMinutes: number;
	syncOnFileChange: boolean;
}

/** Runs one sync; should stop early when `signal` is aborted. */
export type SyncRunner = (
	trigger: SyncTrigger,
	signal: AbortSignal,
) => Promise<void>;

/** Timer functions, replaceable in tests. */
export interface Timers {
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
	setInterval(callback: () => void, ms: number): unknown;
	clearInterval(handle: unknown): void;
	now(): number;
}

/** Delay of the startup sync, so Obsidian can finish loading first. */
export const STARTUP_SYNC_DELAY_MS = 5_000;

/** Quiet period after the last file change before syncing. */
export const FILE_CHANGE_SYNC_DELAY_MS = 15_000;

/**
 * File changes this soon after a sync are ignored: they are most likely the
 * sync's own writes, reported late by the file watcher.
 */
export const FILE_CHANGE_GRACE_MS = 2_000;

export interface SchedulerOptions {
	startupDelayMs?: number;
	fileChangeDelayMs?: number;
	fileChangeGraceMs?: number;
	timers?: Timers;
	/** Called with errors thrown by the runner of an automatic sync. */
	onError?: (error: unknown, trigger: SyncTrigger) => void;
}

const defaultTimers: Timers = {
	setTimeout: (callback, ms) => setTimeout(callback, ms),
	clearTimeout: (handle) =>
		clearTimeout(handle as ReturnType<typeof setTimeout>),
	setInterval: (callback, ms) => setInterval(callback, ms),
	clearInterval: (handle) =>
		clearInterval(handle as ReturnType<typeof setInterval>),
	now: () => Date.now(),
};

/** Schedules syncs from triggers and settings; see the module comment. */
export class SyncScheduler {
	private readonly timers: Timers;
	private readonly startupDelayMs: number;
	private readonly fileChangeDelayMs: number;
	private readonly fileChangeGraceMs: number;
	private readonly onError: (error: unknown, trigger: SyncTrigger) => void;
	private settings: SchedulerSettings | null = null;
	private startupTimer: unknown = null;
	private intervalTimer: unknown = null;
	private intervalMinutes = 0;
	private fileChangeTimer: unknown = null;
	private changedDuringRun = false;
	private lastRunEnd = Number.NEGATIVE_INFINITY;
	private current: AbortController | null = null;
	private stopped = false;

	constructor(
		private readonly runner: SyncRunner,
		options: SchedulerOptions = {},
	) {
		this.timers = options.timers ?? defaultTimers;
		this.startupDelayMs = options.startupDelayMs ?? STARTUP_SYNC_DELAY_MS;
		this.fileChangeDelayMs =
			options.fileChangeDelayMs ?? FILE_CHANGE_SYNC_DELAY_MS;
		this.fileChangeGraceMs = options.fileChangeGraceMs ?? FILE_CHANGE_GRACE_MS;
		this.onError = options.onError ?? (() => {});
	}

	/** Whether a sync started by this scheduler is running. */
	get isRunning(): boolean {
		return this.current !== null;
	}

	/** Starts the automatic triggers, including the startup sync if enabled. */
	start(settings: SchedulerSettings): void {
		if (this.stopped) return;
		if (settings.syncOnStartup) {
			this.startupTimer = this.timers.setTimeout(() => {
				this.startupTimer = null;
				void this.trigger("startup");
			}, this.startupDelayMs);
		}
		this.update(settings);
	}

	/** Applies changed settings: reschedules or cancels automatic triggers. */
	update(settings: SchedulerSettings): void {
		if (this.stopped) return;
		this.settings = { ...settings };
		const minutes = Math.max(0, settings.syncIntervalMinutes);
		if (minutes !== this.intervalMinutes) {
			this.clearInterval();
			this.intervalMinutes = minutes;
			if (minutes > 0) {
				this.intervalTimer = this.timers.setInterval(() => {
					void this.trigger("interval");
				}, minutes * 60_000);
			}
		}
		if (!settings.syncOnFileChange) {
			this.clearFileChangeTimer();
			this.changedDuringRun = false;
		}
	}

	/** Reports a changed file; syncs after a quiet period if enabled. */
	notifyFileChange(): void {
		if (this.stopped || !this.settings?.syncOnFileChange) return;
		if (this.current !== null) {
			this.changedDuringRun = true;
			return;
		}
		if (this.timers.now() - this.lastRunEnd < this.fileChangeGraceMs) return;
		this.scheduleFileChangeSync();
	}

	/**
	 * Syncs now unless a sync is running. Resolves `false` if it did not
	 * start; errors of the runner are thrown.
	 */
	async syncNow(trigger: SyncTrigger = "manual"): Promise<boolean> {
		if (this.stopped || this.current !== null) return false;
		const controller = new AbortController();
		this.current = controller;
		this.clearFileChangeTimer();
		this.changedDuringRun = false;
		try {
			await this.runner(trigger, controller.signal);
		} finally {
			this.current = null;
			this.lastRunEnd = this.timers.now();
			if (this.changedDuringRun && !this.stopped) {
				this.changedDuringRun = false;
				this.scheduleFileChangeSync();
			}
		}
		return true;
	}

	/** Cancels all triggers and aborts the running sync. Final. */
	stop(): void {
		this.stopped = true;
		if (this.startupTimer !== null) {
			this.timers.clearTimeout(this.startupTimer);
			this.startupTimer = null;
		}
		this.clearInterval();
		this.clearFileChangeTimer();
		this.current?.abort(new Error("Syncwell was unloaded."));
	}

	private async trigger(trigger: SyncTrigger): Promise<void> {
		try {
			await this.syncNow(trigger);
		} catch (error) {
			this.onError(error, trigger);
		}
	}

	private scheduleFileChangeSync(): void {
		this.clearFileChangeTimer();
		this.fileChangeTimer = this.timers.setTimeout(() => {
			this.fileChangeTimer = null;
			void this.trigger("file-change");
		}, this.fileChangeDelayMs);
	}

	private clearFileChangeTimer(): void {
		if (this.fileChangeTimer !== null) {
			this.timers.clearTimeout(this.fileChangeTimer);
			this.fileChangeTimer = null;
		}
	}

	private clearInterval(): void {
		if (this.intervalTimer !== null) {
			this.timers.clearInterval(this.intervalTimer);
			this.intervalTimer = null;
		}
		this.intervalMinutes = 0;
	}
}
