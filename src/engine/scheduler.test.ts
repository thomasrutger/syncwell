import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type SchedulerSettings,
	SyncScheduler,
	type SyncTrigger,
} from "./scheduler";

const off: SchedulerSettings = {
	syncOnStartup: false,
	syncIntervalMinutes: 0,
	syncOnFileChange: false,
};

/** A runner that records triggers and stays busy until released. */
function recorder() {
	const runs: SyncTrigger[] = [];
	const signals: AbortSignal[] = [];
	let release: (() => void) | null = null;
	let hold = false;
	const runner = (trigger: SyncTrigger, signal: AbortSignal) => {
		runs.push(trigger);
		signals.push(signal);
		if (!hold) return Promise.resolve();
		return new Promise<void>((resolve) => {
			release = resolve;
		});
	};
	return {
		runs,
		signals,
		runner,
		holdNext() {
			hold = true;
		},
		release() {
			hold = false;
			release?.();
			release = null;
		},
	};
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

const options = {
	startupDelayMs: 1_000,
	fileChangeDelayMs: 10_000,
	fileChangeGraceMs: 2_000,
};

describe("SyncScheduler", () => {
	it("syncs once after the startup delay when enabled", async () => {
		const r = recorder();
		new SyncScheduler(r.runner, options).start({ ...off, syncOnStartup: true });
		await vi.advanceTimersByTimeAsync(999);
		expect(r.runs).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(r.runs).toEqual(["startup"]);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(r.runs).toEqual(["startup"]);
	});

	it("syncs every N minutes and follows interval changes", async () => {
		const r = recorder();
		const scheduler = new SyncScheduler(r.runner, options);
		scheduler.start({ ...off, syncIntervalMinutes: 5 });
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(r.runs).toEqual(["interval", "interval"]);

		scheduler.update({ ...off, syncIntervalMinutes: 1 });
		await vi.advanceTimersByTimeAsync(3 * 60_000);
		expect(r.runs).toHaveLength(5);

		scheduler.update(off);
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(r.runs).toHaveLength(5);
	});

	it("debounces file changes and ignores them when disabled", async () => {
		const r = recorder();
		const scheduler = new SyncScheduler(r.runner, options);
		scheduler.start(off);
		scheduler.notifyFileChange();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(r.runs).toEqual([]);

		scheduler.update({ ...off, syncOnFileChange: true });
		scheduler.notifyFileChange();
		await vi.advanceTimersByTimeAsync(8_000);
		scheduler.notifyFileChange();
		await vi.advanceTimersByTimeAsync(8_000);
		expect(r.runs).toEqual([]);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(r.runs).toEqual(["file-change"]);
	});

	it("cancels a pending file-change sync when the setting is turned off", async () => {
		const r = recorder();
		const scheduler = new SyncScheduler(r.runner, options);
		scheduler.start({ ...off, syncOnFileChange: true });
		scheduler.notifyFileChange();
		scheduler.update(off);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(r.runs).toEqual([]);
	});

	it("never overlaps runs; changes during a run sync afterwards", async () => {
		const r = recorder();
		const scheduler = new SyncScheduler(r.runner, options);
		scheduler.start({
			...off,
			syncIntervalMinutes: 1,
			syncOnFileChange: true,
		});
		r.holdNext();
		const manual = scheduler.syncNow();
		expect(scheduler.isRunning).toBe(true);
		expect(await scheduler.syncNow()).toBe(false);
		scheduler.notifyFileChange();
		await vi.advanceTimersByTimeAsync(3 * 60_000);
		expect(r.runs).toEqual(["manual"]);

		r.release();
		expect(await manual).toBe(true);
		expect(scheduler.isRunning).toBe(false);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(r.runs).toEqual(["manual", "file-change"]);
	});

	it("ignores file changes right after a run (its own writes)", async () => {
		const r = recorder();
		const scheduler = new SyncScheduler(r.runner, options);
		scheduler.start({ ...off, syncOnFileChange: true });
		await scheduler.syncNow();
		await vi.advanceTimersByTimeAsync(1_000);
		scheduler.notifyFileChange();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(r.runs).toEqual(["manual"]);
		scheduler.notifyFileChange();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(r.runs).toEqual(["manual", "file-change"]);
	});

	it("reports errors of automatic runs and keeps scheduling", async () => {
		const errors: SyncTrigger[] = [];
		const runs: SyncTrigger[] = [];
		const scheduler = new SyncScheduler(
			async (trigger) => {
				runs.push(trigger);
				throw new Error("offline");
			},
			{ ...options, onError: (_e, trigger) => errors.push(trigger) },
		);
		scheduler.start({ ...off, syncIntervalMinutes: 1 });
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		expect(errors).toEqual(["interval", "interval"]);
		await expect(scheduler.syncNow()).rejects.toThrow("offline");
	});

	it("stop cancels every trigger and aborts the running sync", async () => {
		const r = recorder();
		const scheduler = new SyncScheduler(r.runner, options);
		scheduler.start({
			syncOnStartup: true,
			syncIntervalMinutes: 1,
			syncOnFileChange: true,
		});
		r.holdNext();
		void scheduler.syncNow();
		scheduler.notifyFileChange();
		scheduler.stop();
		expect(r.signals[0]?.aborted).toBe(true);
		r.release();
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(r.runs).toEqual(["manual"]);
		expect(await scheduler.syncNow()).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});
});
