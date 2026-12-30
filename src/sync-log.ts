/**
 * A short in-memory log of recent sync activity, for troubleshooting. It is
 * kept for the session only and never holds credentials.
 */

export type LogLevel = "info" | "warn" | "error";

export interface LogEntry {
	time: number;
	level: LogLevel;
	message: string;
}

/** Default number of entries kept; older ones are dropped. */
export const MAX_LOG_ENTRIES = 500;

export class SyncLog {
	private readonly items: LogEntry[] = [];
	private readonly listeners = new Set<() => void>();

	constructor(
		private readonly maxEntries = MAX_LOG_ENTRIES,
		private readonly now: () => number = Date.now,
	) {}

	/** Entries, oldest first. */
	get entries(): readonly LogEntry[] {
		return this.items;
	}

	add(level: LogLevel, message: string): void {
		this.items.push({ time: this.now(), level, message });
		if (this.items.length > this.maxEntries) {
			this.items.splice(0, this.items.length - this.maxEntries);
		}
		for (const listener of this.listeners) listener();
	}

	info(message: string): void {
		this.add("info", message);
	}

	warn(message: string): void {
		this.add("warn", message);
	}

	error(message: string): void {
		this.add("error", message);
	}

	clear(): void {
		this.items.length = 0;
		for (const listener of this.listeners) listener();
	}

	/** Calls `listener` after every change; returns a function removing it. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Plain text, one line per entry, e.g. for copying into a bug report. */
	format(): string {
		return this.items.map(formatLogEntry).join("\n");
	}
}

/** One log line: local ISO-like time, level and message. */
export function formatLogEntry(entry: LogEntry): string {
	return `${formatTimestamp(entry.time)} ${entry.level.toUpperCase().padEnd(5)} ${entry.message}`;
}

function formatTimestamp(time: number): string {
	const d = new Date(time);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
