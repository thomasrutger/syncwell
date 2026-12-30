/**
 * One sync run: list both sides, plan, execute. {@link SyncEngine} makes
 * sure only one run per vault is active at a time, also across engine
 * instances (see {@link SyncEngineOptions.lockKey}).
 */

import {
	type Backend,
	type Entry,
	listTree,
	parentPath,
} from "../backends/backend";
import {
	type ConflictResolver,
	type ExecuteResult,
	executePlan,
} from "./execute";
import type { IgnoreMatcher } from "./ignore";
import { type PlanAction, planSync } from "./plan";
import type { SyncState } from "./state";

/** Lock keys of the syncs running in this process. */
const running = new Set<unknown>();

/** Thrown by {@link SyncEngine.sync} while another sync is running. */
export class SyncInProgressError extends Error {
	constructor() {
		super("A sync is already running.");
		this.name = "SyncInProgressError";
	}
}

/** Options for {@link SyncEngine}. */
export interface SyncEngineOptions {
	local: Backend;
	remote: Backend;
	/** The loaded state for this vault and remote target. */
	state: SyncState;
	/** Entries to leave out of the sync on both sides. */
	ignore?: IgnoreMatcher;
	/** Handles `conflict` actions; default keeps them pending. */
	conflictResolver?: ConflictResolver;
	/**
	 * Identifies what the single-flight lock protects; engines with the same
	 * key never sync at the same time. Pass the state file path (one per
	 * vault). Default: the {@link state} object.
	 */
	lockKey?: string;
}

/**
 * What a plan was made from, for checks such as the safety brake
 * (`SafetyContext` in `./safety`).
 */
export interface PlanContext {
	/** The local listing, after ignore rules. */
	local: readonly Entry[];
	/** The remote listing, after ignore rules. */
	remote: readonly Entry[];
	/** Number of files in the state, counted before planning. */
	stateFiles: number;
}

/** Options for one {@link SyncEngine.sync} run. */
export interface SyncRunOptions {
	/**
	 * Called with the plan before anything changes. Returning `false` stops
	 * the run without executing it (e.g. a dry run, or a safety brake that
	 * asks the user first).
	 */
	beforeExecute?: (
		plan: readonly PlanAction[],
		context: PlanContext,
	) => boolean | undefined | Promise<boolean | undefined>;
	/** Stops the run before the next action when aborted. */
	signal?: AbortSignal;
	/** Called after each executed action. */
	onProgress?: (done: number, total: number) => void;
}

/** Result of {@link SyncEngine.sync}. */
export interface SyncResult {
	plan: PlanAction[];
	/** What execution did, or `null` if `beforeExecute` stopped the run. */
	execution: ExecuteResult | null;
}

/** Runs syncs between two backends, one at a time per lock key. */
export class SyncEngine {
	private readonly lockKey: unknown;

	constructor(private readonly options: SyncEngineOptions) {
		this.lockKey = options.lockKey ?? options.state;
	}

	/** Whether a sync with this engine's lock key is currently running. */
	get isRunning(): boolean {
		return running.has(this.lockKey);
	}

	/**
	 * Lists both sides, plans and executes. Listing errors reject (nothing is
	 * planned on a partial listing); execution errors are reported in the
	 * result.
	 * @throws SyncInProgressError if another sync is running.
	 */
	async sync(run: SyncRunOptions = {}): Promise<SyncResult> {
		if (running.has(this.lockKey)) throw new SyncInProgressError();
		running.add(this.lockKey);
		try {
			return await this.doSync(run);
		} finally {
			running.delete(this.lockKey);
		}
	}

	private async doSync(run: SyncRunOptions): Promise<SyncResult> {
		const { local, remote, state } = this.options;
		const [localEntries, remoteEntries] = await Promise.all([
			listTree(local),
			listTree(remote),
		]);
		const localListed = this.filter(localEntries);
		const remoteListed = this.filter(remoteEntries);
		// Counted before planSync consumes the state iterator.
		const stateFiles = countStateFiles(state);
		const plan = planSync({
			local: localListed,
			remote: remoteListed,
			state: state.entries(),
			localMtimePrecisionMs: local.mtimePrecisionMs,
			remoteMtimePrecisionMs: remote.mtimePrecisionMs,
		});
		if (run.signal?.aborted) return { plan, execution: null };
		const context: PlanContext = {
			local: localListed,
			remote: remoteListed,
			stateFiles,
		};
		if ((await run.beforeExecute?.(plan, context)) === false) {
			return { plan, execution: null };
		}
		const execution = await executePlan(plan, {
			local,
			remote,
			state,
			conflictResolver: this.options.conflictResolver,
			signal: run.signal,
			onProgress: run.onProgress,
		});
		return { plan, execution };
	}

	private filter(entries: Entry[]): Entry[] {
		const { ignore } = this.options;
		if (!ignore) return entries;
		const ignoredFolders = new Set<string>();
		const sorted = [...entries].sort((a, b) =>
			a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
		);
		return sorted.filter((entry) => {
			if (
				ignoredFolders.has(parentPath(entry.path)) ||
				ignore.isIgnored(entry.path, entry.kind)
			) {
				if (entry.kind === "folder") ignoredFolders.add(entry.path);
				return false;
			}
			return true;
		});
	}
}

function countStateFiles(state: SyncState): number {
	let n = 0;
	for (const _ of state.entries()) n++;
	return n;
}
