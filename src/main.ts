import { Notice, Platform, Plugin, type TAbstractFile } from "obsidian";
import { createKDriveBackend, type KDriveBackend } from "./backends/kdrive";
import { summarisePlan } from "./engine/dryrun";
import { type ConflictResolver, keepConflictsPending } from "./engine/execute";
import { createIgnoreMatcher, type IgnoreMatcher } from "./engine/ignore";
import type { PlanAction } from "./engine/plan";
import { checkSafety } from "./engine/safety";
import { SyncScheduler, type SyncTrigger } from "./engine/scheduler";
import { AdapterStatePersistence, SyncState, statePath } from "./engine/state";
import {
	type PlanContext,
	SyncEngine,
	SyncInProgressError,
	type SyncResult,
} from "./engine/sync";
import { VaultBackend } from "./local/vault-backend";
import {
	createDebouncedSaver,
	type DebouncedSaver,
	defaultDeviceName,
	defaultSettings,
	migrateSettings,
	SETTINGS_SAVE_DELAY_MS,
	type SyncwellSettings,
} from "./settings";
import { SyncLog } from "./sync-log";
import { DryRunModal } from "./ui/dryrun-modal";
import { confirmLargeSync } from "./ui/safety-modal";
import { describeReason } from "./ui/safety-modal-text";
import { SyncwellSettingTab } from "./ui/settings-tab";
import {
	errorMessage,
	type SyncStatus,
	shouldNotify,
	statusBarText,
	statusBarTooltip,
	summariseResult,
	triggerLabel,
} from "./ui/status-text";
import { SyncLogModal } from "./ui/sync-log-modal";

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

	/** Recent sync activity, shown by the "Show sync log" command. */
	readonly syncLog = new SyncLog();
	private readonly scheduler = new SyncScheduler(
		(trigger, signal) => this.runSync(trigger, signal),
		{
			onError: (error) =>
				console.error("Syncwell: automatic sync failed", error),
		},
	);
	private statusBarEl: HTMLElement | null = null;
	private status: SyncStatus = { state: "idle", lastSync: null };
	private lastSync: number | null = null;
	private unloaded = false;
	private remote: { key: string; backend: KDriveBackend } | null = null;
	private ignore: { key: string; matcher: IgnoreMatcher | null } | null = null;

	override async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new SyncwellSettingTab(this.app, this));

		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.addClass("mod-clickable");
		this.registerDomEvent(this.statusBarEl, "click", () => this.openLog());
		this.setStatus(
			this.isConfigured()
				? { state: "idle", lastSync: null }
				: { state: "needs-setup" },
		);

		this.addRibbonIcon("refresh-cw", "Sync now", () => {
			void this.syncNow();
		});
		this.addCommand({
			id: "sync-now",
			name: "Sync now",
			callback: () => {
				void this.syncNow();
			},
		});
		this.addCommand({
			id: "dry-run",
			name: "Dry run",
			callback: () => {
				void this.syncNow("dry-run");
			},
		});
		this.addCommand({
			id: "open-sync-log",
			name: "Show sync log",
			callback: () => this.openLog(),
		});

		this.register(
			this.onSettingsChange((settings) => {
				this.scheduler.update(settings);
				if (this.status.state === "needs-setup" && this.isConfigured()) {
					this.setStatus({ state: "idle", lastSync: this.lastSync });
				}
			}),
		);

		this.app.workspace.onLayoutReady(() => {
			if (this.unloaded) return;
			// Registered only now: while the vault loads, Obsidian reports
			// every existing file as created.
			const onChange = (file: TAbstractFile) => this.onFileChange(file.path);
			const onRename = (file: TAbstractFile, oldPath: string) => {
				this.onFileChange(file.path);
				this.onFileChange(oldPath);
			};
			this.registerEvent(this.app.vault.on("create", onChange));
			this.registerEvent(this.app.vault.on("modify", onChange));
			this.registerEvent(this.app.vault.on("delete", onChange));
			this.registerEvent(this.app.vault.on("rename", onRename));
			this.scheduler.start(this.settings);
		});
	}

	override onunload(): void {
		this.unloaded = true;
		this.scheduler.stop();
		this.settingsListeners.clear();
		void this.flushSettings();
	}

	/**
	 * Syncs now (or makes a dry run), unless a sync is already running.
	 * Problems are reported in the status bar, the log and a notice.
	 */
	async syncNow(trigger: "manual" | "dry-run" = "manual"): Promise<void> {
		try {
			const started = await this.scheduler.syncNow(trigger);
			if (!started) new Notice("Syncwell: a sync is already running.");
		} catch (error) {
			console.error("Syncwell: sync failed", error);
		}
	}

	/** Opens the sync log. */
	openLog(): void {
		new SyncLogModal(this.app, this.syncLog).open();
	}

	/**
	 * Conflict handling. The default keeps both sides untouched and reports
	 * conflicts as pending; the keep-both resolver (#11) plugs in here.
	 */
	protected createConflictResolver(): ConflictResolver {
		return keepConflictsPending;
	}

	/** One run, started by the {@link SyncScheduler}; never overlapping. */
	private async runSync(
		trigger: SyncTrigger,
		signal: AbortSignal,
	): Promise<void> {
		const dryRun = trigger === "dry-run";
		const label = triggerLabel(trigger);
		const remote = this.remoteBackend();
		if (remote === null) {
			this.setStatus({ state: "needs-setup" });
			this.syncLog.warn(`Skipped ${label}: kDrive is not set up.`);
			if (trigger === "manual" || dryRun) {
				new Notice(
					"Syncwell: enter your kDrive details in the settings first.",
				);
			}
			return;
		}

		this.syncLog.info(`Starting ${label}.`);
		this.setStatus({ state: "syncing", done: 0, total: null });
		try {
			const engine = await this.createEngine(remote);
			const result = await engine.sync({
				signal,
				beforeExecute: (plan, context) =>
					dryRun
						? this.showDryRun(plan)
						: this.applySafetyBrake(plan, context, signal),
				onProgress: (done, total) =>
					this.setStatus({ state: "syncing", done, total }),
			});
			if (signal.aborted) return;
			if (dryRun) {
				this.setStatus({ state: "idle", lastSync: this.lastSync });
				return;
			}
			this.report(trigger, result);
		} catch (error) {
			if (signal.aborted) return;
			const message =
				error instanceof SyncInProgressError
					? "A sync is already running."
					: errorMessage(error);
			console.error(`Syncwell: ${label} failed`, error);
			this.syncLog.error(`${label} failed: ${message}`);
			this.setStatus({ state: "error", message, lastSync: this.lastSync });
			if (
				shouldNotify(
					trigger,
					{ level: "error", changed: false },
					Platform.isMobile,
				)
			) {
				new Notice(`Syncwell: sync failed. ${message}`);
			}
		}
	}

	private async createEngine(remote: KDriveBackend): Promise<SyncEngine> {
		const path = statePath(this.pluginDir());
		const { driveId, remoteFolder } = remote.connection.config;
		const state = await SyncState.load(
			new AdapterStatePersistence(this.app.vault.adapter, path),
			`kdrive:${driveId}:/${remoteFolder}`,
		);
		if (state.emptyReason !== null) {
			this.syncLog.info(
				`No usable sync state (${state.emptyReason}): this is a first sync; differing files are kept as both versions.`,
			);
		}
		return new SyncEngine({
			local: VaultBackend.fromApp(this.app),
			remote,
			state,
			ignore: createIgnoreMatcher(this.ignoreOptions()),
			conflictResolver: this.createConflictResolver(),
			lockKey: path,
		});
	}

	/** Opens the dry-run summary and stops the run before it executes. */
	private showDryRun(plan: readonly PlanAction[]): false {
		const summary = summarisePlan(plan);
		this.syncLog.info(`Dry run: ${summary.totalChanges} change(s) planned.`);
		new DryRunModal(this.app, summary).open();
		return false;
	}

	/** Asks the user before a sync that trips the safety brake. */
	private async applySafetyBrake(
		plan: readonly PlanAction[],
		context: PlanContext,
		signal: AbortSignal,
	): Promise<boolean> {
		const safety = checkSafety(plan, context, this.settings.safety);
		if (safety.ok) return true;
		for (const reason of safety.reasons) {
			this.syncLog.warn(`Safety brake: ${describeReason(reason)}`);
		}
		this.setStatus({ state: "waiting", lastSync: this.lastSync });
		const confirmed = await confirmLargeSync(this.app, safety);
		if (signal.aborted) return false;
		this.syncLog.info(
			confirmed
				? "Large sync confirmed by the user."
				: "Large sync cancelled by the user.",
		);
		this.setStatus({ state: "syncing", done: 0, total: plan.length });
		return confirmed;
	}

	private report(trigger: SyncTrigger, result: SyncResult): void {
		const { execution } = result;
		for (const failure of execution?.failed ?? []) {
			const detail = failure.error ? `: ${errorMessage(failure.error)}` : "";
			this.syncLog.warn(
				`Not synced (${failure.reason}): ${actionPath(failure.action)}${detail}`,
			);
		}
		for (const conflict of execution?.pendingConflicts ?? []) {
			this.syncLog.warn(`Conflict pending: ${conflict.path}`);
		}
		const summary = summariseResult(result);
		this.syncLog.add(summary.level, summary.message);
		if (execution !== null && execution.aborted === null) {
			this.lastSync = Date.now();
		}
		this.setStatus(
			summary.level === "error"
				? { state: "error", message: summary.message, lastSync: this.lastSync }
				: { state: "idle", lastSync: this.lastSync },
		);
		if (shouldNotify(trigger, summary, Platform.isMobile)) {
			new Notice(`Syncwell: ${summary.message}`);
		}
	}

	private onFileChange(path: string): void {
		if (!this.settings.syncOnFileChange) return;
		if (this.ignoreMatcher()?.isIgnored(path) ?? false) return;
		this.scheduler.notifyFileChange();
	}

	private setStatus(status: SyncStatus): void {
		this.status = status;
		const el = this.statusBarEl;
		if (el === null) return;
		el.setText(statusBarText(status));
		el.setAttr("aria-label", statusBarTooltip(status));
		el.toggleClass("syncwell-status-error", status.state === "error");
	}

	private isConfigured(): boolean {
		const { driveId, token } = this.settings.kdrive;
		return driveId !== "" && token !== "";
	}

	/** The kDrive backend for the current settings, or `null` if not set up. */
	private remoteBackend(): KDriveBackend | null {
		if (!this.isConfigured()) return null;
		const key = JSON.stringify(this.settings.kdrive);
		if (this.remote?.key !== key) {
			try {
				this.remote = {
					key,
					backend: createKDriveBackend(this.settings.kdrive),
				};
			} catch (error) {
				this.syncLog.error(`Invalid kDrive settings: ${errorMessage(error)}`);
				return null;
			}
		}
		return this.remote.backend;
	}

	private ignoreOptions() {
		return {
			configDir: this.app.vault.configDir,
			pluginId: this.manifest.id,
			syncConfigDir: this.settings.syncConfigDir,
			userPatterns: this.settings.ignorePatterns,
		};
	}

	/** The ignore rules for file-change events; `null` if a pattern is invalid. */
	private ignoreMatcher(): IgnoreMatcher | null {
		const options = this.ignoreOptions();
		const key = JSON.stringify(options);
		if (this.ignore?.key !== key) {
			let matcher: IgnoreMatcher | null = null;
			try {
				matcher = createIgnoreMatcher(options);
			} catch {
				// Reported by the next sync, which fails with the same error.
			}
			this.ignore = { key, matcher };
		}
		return this.ignore.matcher;
	}

	private pluginDir(): string {
		return (
			this.manifest.dir ??
			`${this.app.vault.configDir}/plugins/${this.manifest.id}`
		);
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

function actionPath(action: PlanAction): string {
	return action.type === "rename"
		? `${action.from} → ${action.to}`
		: action.path;
}
