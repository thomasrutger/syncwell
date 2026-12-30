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
 *   actions still run. Actions on either name of a rename that did not
 *   run, or inside a folder whose rename or creation failed, are skipped,
 *   and so is the `forget` of a state record whose replacing action did not
 *   complete, so the record survives for the retry.
 * - A file is never deleted while another state record shares its
 *   {@link pathKey}: the state cannot tell which case variant is current.
 * - After a download the local file is stat'ed again, and after an upload
 *   the local source is; if it no longer matches exactly (edited
 *   meanwhile) the file is not recorded as synced. Errors that affect the whole backend (offline, busy,
 *   rate limited, bad credentials) and state save errors abort the run
 *   cleanly instead.
 * - Folder deletes with `onlyIfEmpty` only delete empty folders: checked by
 *   listing, then again by the backend (`DeleteOptions.onlyIfEmpty`) right
 *   before deleting. Without an atomic backend check, a child created in
 *   that last short window goes to the trash with the folder.
 * - Conflicts are delegated to a {@link ConflictResolver} (the keep-both
 *   resolver is in `conflict.ts`); the default keeps both sides untouched
 *   and reports the conflict as pending.
 */

import {
	AuthError,
	type Backend,
	ConflictError,
	type Entry,
	matchesExpected,
	NetworkError,
	NotFoundError,
	pathKey,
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
	/**
	 * Resolved; the executor applies `updates` to the state. `copies` lists
	 * the conflict copies created, reported in
	 * {@link ExecuteResult.conflictCopies}.
	 */
	| { resolved: true; updates: StateUpdate[]; copies?: string[] }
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
	/** Paths of the conflict copies created by this run, to notify the user. */
	conflictCopies: string[];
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
	| { type: "done"; updates: StateUpdate[]; copies?: string[] }
	| { type: "skipped"; reason: ActionSkip["reason"]; detail?: string };

const DONE: Outcome = { type: "done", updates: [] };

function notEmpty(detail: string): Outcome {
	return { type: "skipped", reason: "not-empty", detail };
}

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
	/** Path keys (per side) of folders whose rename or creation failed. */
	private readonly blocked: Record<Side, string[]> = { local: [], remote: [] };
	/** Path keys of renames that failed or were blocked (both names). */
	private readonly renameKeys = new Set<string>();
	/** Path keys of actions that failed, were blocked or were skipped. */
	private readonly unfinished = new Set<string>();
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
			conflictCopies: [],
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
					this.block(action);
					this.markUnfinished(action);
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
						this.markUnfinished(action);
						result.failed.push({
							action,
							reason: error instanceof ConflictError ? "changed" : "error",
							error,
						});
					}
					if (outcome?.type === "done") {
						result.completed[action.type]++;
						result.conflictCopies.push(...(outcome.copies ?? []));
						await this.update(outcome.updates);
					} else if (outcome?.type === "skipped") {
						this.markUnfinished(action);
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
				done++;
				try {
					onProgress?.(done, plan.length);
				} catch {
					// A broken progress display must not affect the sync.
				}
			}
		} catch (error) {
			if (!(error instanceof StateError)) throw error;
			result.aborted = { error: error.error };
		} finally {
			try {
				await state.flush();
			} catch (error) {
				result.aborted ??= { error };
			}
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
		await this.verifyWritten(to, path, data.byteLength, written);
		if (from === "local") await this.verifySource(sourceEntry);
		const copied = snapshotOf(sourceEntry);
		const file: SyncedFile =
			from === "local"
				? { local: copied, remote: snapshotOf(written) }
				: { local: snapshotOf(written), remote: copied };
		return { type: "done", updates: [{ type: "set", path, file }] };
	}

	/**
	 * Checks that the written file is still what was written, so an edit made
	 * right after the write is not recorded as synced. Locally (cheap) the
	 * file is stat'ed again; remotely only the returned size is checked.
	 * @throws ConflictError if it differs; the state is then left as it was,
	 *   so the next sync sees the file as changed.
	 */
	private async verifyWritten(
		side: Side,
		path: string,
		size: number,
		written: Entry,
	): Promise<void> {
		let ok = written.size === size;
		if (ok && side === "local") {
			const now = await this.backends.local.stat(path);
			ok = matchesExpected(now, snapshotOf(written));
		}
		if (!ok) {
			throw new ConflictError(`${path} changed while it was being written`);
		}
	}

	/**
	 * Checks that an uploaded local file still exactly matches its listing,
	 * so an edit made during the upload is not recorded as synced (the
	 * planner's mtime tolerance could otherwise hide it). Cheap: no network.
	 * @throws ConflictError if it changed; the state is left as it was, so
	 *   the next sync sees both sides changed and keeps both.
	 */
	private async verifySource(source: Entry): Promise<void> {
		const now = await this.backends.local.stat(source.path);
		if (!matchesExpected(now, snapshotOf(source))) {
			throw new ConflictError(`${source.path} changed while uploading`);
		}
	}

	private async conflict(action: ConflictAction): Promise<Outcome> {
		const resolution = await this.resolver.resolve(action, {
			local: this.backends.local,
			remote: this.backends.remote,
			state: this.options.state,
		});
		return resolution.resolved
			? {
					type: "done",
					updates: resolution.updates,
					copies: resolution.copies,
				}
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
					return notEmpty(`${children.length} entries remain`);
				}
				// The backend checks again right before deleting. Backends
				// without an atomic check leave a short window in which a
				// child created meanwhile is trashed with the folder (it
				// stays recoverable from the trash).
				try {
					await backend.delete(entry.path, { onlyIfEmpty: true });
				} catch (error) {
					if (error instanceof ConflictError) {
						return notEmpty("entries appeared before deleting");
					}
					throw error;
				}
				return DONE;
			}
			await backend.delete(entry.path);
			return DONE;
		}
		const key = pathKey(entry.path);
		for (const [recorded] of this.options.state.entries()) {
			if (recorded !== entry.path && pathKey(recorded) === key) {
				// Two records for case variants of one name: the state cannot
				// tell which side is current, so never delete on it.
				throw new Error(
					`Not deleting ${entry.path}: the state also records ${recorded}`,
				);
			}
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

	/**
	 * Records what later actions depend on after a rename or mkdir did not
	 * run: every action on either name of a rename (the plan already uses
	 * the new name, which does not exist yet), and everything inside such
	 * a folder.
	 */
	private block(action: PlanAction): void {
		if (action.type === "rename") {
			this.renameKeys.add(pathKey(action.from)).add(pathKey(action.to));
			if (action.kind === "folder") {
				this.blocked[action.side].push(
					pathKey(action.from),
					pathKey(action.to),
				);
			}
		} else if (action.type === "mkdir") {
			this.blocked[action.side].push(pathKey(action.path));
		}
	}

	/**
	 * Remembers an action that did not complete, so the `forget` of a state
	 * record it supersedes (e.g. the old name of a renamed file) is skipped
	 * and the record stays for the next sync.
	 */
	private markUnfinished(action: PlanAction): void {
		for (const path of actionPaths(action)) this.unfinished.add(pathKey(path));
	}

	private isBlocked(action: PlanAction): boolean {
		const sides: readonly Side[] =
			"side" in action ? [action.side] : ["local", "remote"];
		const keys = actionPaths(action).map(pathKey);
		if (action.type === "forget" && this.unfinished.has(keys[0] as string)) {
			return true;
		}
		if (keys.some((key) => this.renameKeys.has(key))) return true;
		return sides.some((side) =>
			this.blocked[side].some((prefix) =>
				keys.some((key) => key.startsWith(`${prefix}/`)),
			),
		);
	}
}

function actionPaths(action: PlanAction): string[] {
	return action.type === "rename" ? [action.from, action.to] : [action.path];
}
