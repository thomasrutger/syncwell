/**
 * Sync execution: applies a plan from {@link planSync} through the two
 * backends.
 *
 * Actions run one at a time, in plan order. Safety rules:
 *
 * - Every write, rename and file delete carries the `expected` precondition
 *   taken from the plan, so a file that changed since it was listed makes
 *   the backend throw a {@link ConflictError}. The action is then reported
 *   as changed concurrently and nothing is overwritten; the next sync plans
 *   it again from fresh listings.
 * - The state is updated only after an action completed, one action at a
 *   time, and saved periodically (see {@link SyncState}) and at the end. A
 *   crash therefore loses at most some state updates, never data: a path
 *   whose update was lost looks new or changed next time, which leads to a
 *   copy, a link or a keep-both conflict, never to a deletion.
 * - A failing action is reported and retried by the next sync; the other
 *   actions still run. Actions inside a folder whose rename or creation
 *   failed are skipped. Errors that affect the whole backend (offline, busy,
 *   rate limited, bad credentials) and state save errors abort the run
 *   cleanly instead.
 * - Folder deletes with `onlyIfEmpty` only delete empty folders.
 * - Conflicts are delegated to a {@link ConflictResolver}; the default keeps
 *   both sides untouched and reports the conflict as pending.
 */

import {
	AuthError,
	type Backend,
	ConflictError,
	type Entry,
	NetworkError,
	NotFoundError,
	RateLimitError,
	type Snapshot,
} from "../backends/backend";
import type { ConflictAction, PlanAction, Side } from "./plan";
import { type SyncedFile, type SyncState, snapshotOf } from "./state";

/** A change to the sync state, applied by the executor. */
export type StateUpdate =
	| { type: "set"; path: string; file: SyncedFile }
	| { type: "delete"; path: string };

/** What a {@link ConflictResolver} may use. */
export interface ConflictContext {
	local: Backend;
	remote: Backend;
	/** Read-only view of the state; return changes as {@link StateUpdate}s. */
	state: Pick<SyncState, "get">;
}

/** Outcome of {@link ConflictResolver.resolve}. */
export type ConflictResolution =
	/** Resolved; the executor applies `updates` to the state. */
	| { resolved: true; updates: StateUpdate[] }
	/** Left as is; reported as a pending conflict. */
	| { resolved: false; reason?: string };

/**
 * Handles `conflict` actions: keeps both versions (conflict copies) and
 * compares the bytes of `mayBeIdentical` files. It may throw backend errors,
 * which are handled like those of any other action. It must never overwrite
 * a file without an `expected` precondition.
 */
export interface ConflictResolver {
	resolve(
		action: ConflictAction,
		context: ConflictContext,
	): Promise<ConflictResolution>;
}

/**
 * The default {@link ConflictResolver}: leaves both sides and the state
 * untouched, so every conflict stays pending.
 */
export const keepConflictsPending: ConflictResolver = {
	resolve: async () => ({
		resolved: false,
		reason: "conflict handling not available",
	}),
};

/** Options for {@link executePlan}. */
export interface ExecuteOptions {
	local: Backend;
	remote: Backend;
	state: SyncState;
	/** Default {@link keepConflictsPending}. */
	conflictResolver?: ConflictResolver;
	/** Stops the run before the next action when aborted. */
	signal?: AbortSignal;
	/** Called after each action, whatever its outcome. */
	onProgress?: (done: number, total: number) => void;
}

/** An action that did not complete; it is planned again next sync. */
export interface ActionFailure {
	action: PlanAction;
	/**
	 * `changed`: the target changed since it was listed (precondition
	 * failed); `dependency`: a folder it depends on could not be renamed or
	 * created; `error`: any other error.
	 */
	reason: "changed" | "dependency" | "error";
	error?: unknown;
}

/** An action deliberately left undone. */
export interface ActionSkip {
	action: PlanAction;
	/**
	 * `conflict-pending`: the conflict resolver kept both sides as they are;
	 * `not-empty`: a folder to delete only if empty still has entries.
	 */
	reason: "conflict-pending" | "not-empty";
	detail?: string;
}

/** Summary of {@link executePlan}. */
export interface ExecuteResult {
	/** Number of actions in the plan. */
	total: number;
	/**
	 * Completed actions, per action type (also counted when the following
	 * state update failed and aborted the run).
	 */
	completed: Record<PlanAction["type"], number>;
	failed: ActionFailure[];
	skipped: ActionSkip[];
	/** Conflicts left for the user (skipped with `conflict-pending`). */
	pendingConflicts: ConflictAction[];
	/**
	 * Set when the run stopped early; the actions after it were not tried.
	 * `error` is the backend or state error, or the abort reason.
	 */
	aborted: { error: unknown; action?: PlanAction } | null;
}

/**
 * Whether an error affects the whole backend rather than one action, so the
 * run should stop: offline, server errors, kDrive busy (a
 * {@link NetworkError}), rate limiting and invalid credentials.
 */
export function isRunAbortingError(error: unknown): boolean {
	return (
		error instanceof NetworkError ||
		error instanceof RateLimitError ||
		error instanceof AuthError
	);
}

/** Thrown internally when the state cannot be updated or saved. */
class StateError extends Error {
	constructor(readonly error: unknown) {
		super("Saving the sync state failed");
	}
}

type Outcome =
	| { type: "done"; updates: StateUpdate[] }
	| { type: "skipped"; reason: ActionSkip["reason"]; detail?: string };

const DONE: Outcome = { type: "done", updates: [] };

/**
 * Applies `plan` in order and returns what happened. Backend errors never
 * reject; they are reported in the result. The state is flushed at the end,
 * also when the run is aborted.
 */
export async function executePlan(
	plan: readonly PlanAction[],
	options: ExecuteOptions,
): Promise<ExecuteResult> {
	return new Executor(options).run(plan);
}

class Executor {
	private readonly backends: Record<Side, Backend>;
	private readonly resolver: ConflictResolver;
	/** Paths (per side) whose rename or creation failed. */
	private readonly blocked: Record<Side, string[]> = { local: [], remote: [] };
	/** Entries returned by file renames, by side and new path. */
	private readonly renamed: Record<Side, Map<string, Entry>> = {
		local: new Map(),
		remote: new Map(),
	};

	constructor(private readonly options: ExecuteOptions) {
		this.backends = { local: options.local, remote: options.remote };
		this.resolver = options.conflictResolver ?? keepConflictsPending;
	}

	async run(plan: readonly PlanAction[]): Promise<ExecuteResult> {
		const result: ExecuteResult = {
			total: plan.length,
			completed: {
				rename: 0,
				mkdir: 0,
				upload: 0,
				download: 0,
				link: 0,
				conflict: 0,
				delete: 0,
				forget: 0,
			},
			failed: [],
			skipped: [],
			pendingConflicts: [],
			aborted: null,
		};
		const { signal, onProgress, state } = this.options;
		let done = 0;
		try {
			for (const action of plan) {
				if (signal?.aborted) {
					result.aborted = { error: signal.reason };
					break;
				}
				if (this.isBlocked(action)) {
					result.failed.push({ action, reason: "dependency" });
				} else {
					let outcome: Outcome | undefined;
					try {
						outcome = await this.apply(action);
					} catch (error) {
						if (isRunAbortingError(error)) {
							result.aborted = { error, action };
							break;
						}
						this.block(action);
						result.failed.push({
							action,
							reason: error instanceof ConflictError ? "changed" : "error",
							error,
						});
					}
					if (outcome?.type === "done") {
						result.completed[action.type]++;
						await this.update(outcome.updates);
					} else if (outcome?.type === "skipped") {
						result.skipped.push({
							action,
							reason: outcome.reason,
							detail: outcome.detail,
						});
						if (action.type === "conflict") {
							result.pendingConflicts.push(action);
						}
					}
				}
				onProgress?.(++done, plan.length);
			}
		} catch (error) {
			if (!(error instanceof StateError)) throw error;
			result.aborted = { error: error.error };
		}
		try {
			await state.flush();
		} catch (error) {
			result.aborted ??= { error };
		}
		return result;
	}

	private async update(updates: StateUpdate[]): Promise<void> {
		const { state } = this.options;
		try {
			for (const update of updates) {
				if (update.type === "set") {
					await state.set(update.path, update.file);
				} else {
					await state.delete(update.path);
				}
			}
		} catch (error) {
			throw new StateError(error);
		}
	}

	private apply(action: PlanAction): Promise<Outcome> {
		switch (action.type) {
			case "rename":
				return this.rename(action.side, action.from, action.to, action.entry);
			case "mkdir":
				return this.backends[action.side].mkdir(action.path).then(() => DONE);
			case "upload":
				return this.transfer(action.path, "local", action.local, action.remote);
			case "download":
				return this.transfer(
					action.path,
					"remote",
					action.remote,
					action.local,
				);
			case "link":
				return Promise.resolve({
					type: "done",
					updates: [
						{
							type: "set",
							path: action.path,
							file: {
								local: snapshotOf(this.current("local", action.local)),
								remote: snapshotOf(this.current("remote", action.remote)),
							},
						},
					],
				});
			case "conflict":
				return this.conflict(action);
			case "delete":
				return this.delete(action.side, action.entry, action.onlyIfEmpty);
			case "forget":
				return Promise.resolve({
					type: "done",
					updates: [{ type: "delete", path: action.path }],
				});
		}
	}

	private async rename(
		side: Side,
		from: string,
		to: string,
		entry: Entry,
	): Promise<Outcome> {
		const expected =
			entry.kind === "file" ? this.expected(side, entry) : undefined;
		const result = await this.backends[side].rename(from, to, { expected });
		if (entry.kind === "file") this.renamed[side].set(to, result);
		return DONE;
	}

	/** Copies `source` from `from` to the other side, over `target`. */
	private async transfer(
		path: string,
		from: Side,
		source: Entry,
		target: Entry | null,
	): Promise<Outcome> {
		const to: Side = from === "local" ? "remote" : "local";
		const sourceEntry = this.current(from, source);
		const data = await this.backends[from].read(sourceEntry.path);
		const written = await this.backends[to].write(path, data, {
			mtime: sourceEntry.mtime,
			expected: target ? this.expected(to, target) : null,
		});
		const copied = snapshotOf(sourceEntry);
		const file: SyncedFile =
			from === "local"
				? { local: copied, remote: snapshotOf(written) }
				: { local: snapshotOf(written), remote: copied };
		return { type: "done", updates: [{ type: "set", path, file }] };
	}

	private async conflict(action: ConflictAction): Promise<Outcome> {
		const resolution = await this.resolver.resolve(action, {
			local: this.backends.local,
			remote: this.backends.remote,
			state: this.options.state,
		});
		return resolution.resolved
			? { type: "done", updates: resolution.updates }
			: {
					type: "skipped",
					reason: "conflict-pending",
					detail: resolution.reason,
				};
	}

	private async delete(
		side: Side,
		entry: Entry,
		onlyIfEmpty: boolean,
	): Promise<Outcome> {
		const backend = this.backends[side];
		if (entry.kind === "folder") {
			if (onlyIfEmpty) {
				let children: Entry[];
				try {
					children = await backend.list(entry.path);
				} catch (error) {
					if (error instanceof NotFoundError) return DONE;
					throw error;
				}
				if (children.length > 0) {
					return {
						type: "skipped",
						reason: "not-empty",
						detail: `${children.length} entries remain`,
					};
				}
			}
			await backend.delete(entry.path);
			return DONE;
		}
		await backend.delete(entry.path, {
			expected: this.expected(side, entry),
		});
		return {
			type: "done",
			updates: [{ type: "delete", path: entry.path }],
		};
	}

	/**
	 * The entry as it is now, if a file rename in this run returned it.
	 * Entries inside renamed folders are assumed to keep their metadata.
	 */
	private current(side: Side, entry: Entry): Entry {
		return this.renamed[side].get(entry.path) ?? entry;
	}

	private expected(side: Side, entry: Entry): Snapshot {
		const { revision, size, mtime } = this.current(side, entry);
		return revision === undefined ? { size, mtime } : { revision, size, mtime };
	}

	/** Records the folders later actions depend on after a failed action. */
	private block(action: PlanAction): void {
		if (action.type === "rename" && action.kind === "folder") {
			this.blocked[action.side].push(action.from, action.to);
		} else if (action.type === "mkdir") {
			this.blocked[action.side].push(action.path);
		}
	}

	private isBlocked(action: PlanAction): boolean {
		const paths: [Side, string][] = [];
		switch (action.type) {
			case "rename":
				paths.push([action.side, action.from], [action.side, action.to]);
				break;
			case "mkdir":
			case "delete":
				paths.push([action.side, action.path]);
				break;
			case "forget":
				return false;
			default:
				paths.push(["local", action.path], ["remote", action.path]);
		}
		return paths.some(([side, path]) =>
			this.blocked[side].some(
				(prefix) => path !== prefix && path.startsWith(`${prefix}/`),
			),
		);
	}
}
