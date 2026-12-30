import { afterEach, describe, expect, it } from "vitest";
import {
	type Backend,
	type BackendError,
	type Change,
	ConflictError,
	type Entry,
	listTree,
	NotFoundError,
} from "./backend";

/**
 * Creates a backend whose root is an empty folder. Each test calls it once.
 */
export type BackendFactory = () => Backend | Promise<Backend>;

/** Options for {@link runBackendContractTests}. */
export interface ContractTestOptions {
	/**
	 * Called after each test for every backend the factory created in it,
	 * e.g. to remove a remote test folder or a temporary directory.
	 */
	cleanup?: (backend: Backend) => void | Promise<void>;
	/** Per-test timeout in milliseconds, e.g. for slow remote backends. */
	timeoutMs?: number;
}

const MTIME = Date.UTC(2024, 0, 2, 3, 4, 5, 678);

const bytes = (text: string): ArrayBuffer => {
	const encoded = new TextEncoder().encode(text);
	return encoded.buffer.slice(
		encoded.byteOffset,
		encoded.byteOffset + encoded.byteLength,
	) as ArrayBuffer;
};

const text = (data: ArrayBuffer): string => new TextDecoder().decode(data);

const paths = (entries: Entry[]): string[] => entries.map((e) => e.path).sort();

async function rejectsWith(
	promise: Promise<unknown>,
	type: new (...args: never[]) => BackendError,
): Promise<void> {
	const error = await promise.then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(type);
}

/**
 * Registers the backend contract tests (see `backend.ts`) for a backend
 * implementation. Call it from a test file:
 * `runBackendContractTests("MemoryBackend", () => new MemoryBackend())`.
 */
export function runBackendContractTests(
	name: string,
	createBackend: BackendFactory,
	options: ContractTestOptions = {},
): void {
	const created: Backend[] = [];
	const factory = async (): Promise<Backend> => {
		const backend = await createBackend();
		created.push(backend);
		return backend;
	};
	const write = (b: Backend, path: string, content: string, mtime = MTIME) =>
		b.write(path, bytes(content), { mtime });

	describe(`${name} (backend contract)`, { timeout: options.timeoutMs }, () => {
		afterEach(async () => {
			const backends = created.splice(0);
			if (options.cleanup) {
				for (const backend of backends) {
					await options.cleanup(backend);
				}
			}
		});

		it("stats the root as an empty folder", async () => {
			const b = await factory();
			expect(await b.stat("")).toMatchObject({ path: "", kind: "folder" });
			expect(await b.list("")).toEqual([]);
			expect(await listTree(b)).toEqual([]);
		});

		it("checks the connection", async () => {
			const b = await factory();
			await expect(b.checkConnection()).resolves.toBeUndefined();
		});

		describe("write and read", () => {
			it("writes a file and reads it back", async () => {
				const b = await factory();
				const entry = await write(b, "note.md", "hello");
				expect(entry).toMatchObject({
					path: "note.md",
					kind: "file",
					size: 5,
				});
				expect(text(await b.read("note.md"))).toBe("hello");
				expect(await b.stat("note.md")).toMatchObject({
					path: "note.md",
					kind: "file",
					size: 5,
					mtime: entry.mtime,
				});
			});

			it("reports the mtime within the backend's precision", async () => {
				const b = await factory();
				const entry = await write(b, "a.md", "x");
				expect(Math.abs(entry.mtime - MTIME)).toBeLessThan(
					Math.max(b.mtimePrecisionMs, 1),
				);
				expect((await b.stat("a.md"))?.mtime).toBe(entry.mtime);
			});

			it("returns the same entry from write and stat", async () => {
				const b = await factory();
				const entry = await write(b, "a.md", "x");
				const stat = await b.stat("a.md");
				expect(stat?.revision).toBe(entry.revision);
				expect(stat?.size).toBe(entry.size);
			});

			it("overwrites a file and changes its revision", async () => {
				const b = await factory();
				const first = await write(b, "a.md", "one");
				const second = await write(b, "a.md", "three", MTIME + 5000);
				expect(text(await b.read("a.md"))).toBe("three");
				expect(second.size).toBe(5);
				if (first.revision !== undefined) {
					expect(second.revision).not.toBe(first.revision);
				}
			});

			it("writes an empty file", async () => {
				const b = await factory();
				expect((await write(b, "empty.md", "")).size).toBe(0);
				expect((await b.read("empty.md")).byteLength).toBe(0);
			});

			it("rejects a write when the parent folder is missing", async () => {
				const b = await factory();
				await rejectsWith(write(b, "missing/a.md", "x"), NotFoundError);
			});

			it("rejects a write over a folder", async () => {
				const b = await factory();
				await b.mkdir("dir");
				await rejectsWith(write(b, "dir", "x"), ConflictError);
			});

			it("rejects reading a missing file", async () => {
				const b = await factory();
				await rejectsWith(b.read("missing.md"), NotFoundError);
			});

			it("returns null when statting a missing path", async () => {
				const b = await factory();
				expect(await b.stat("missing.md")).toBeNull();
				expect(await b.stat("missing/a.md")).toBeNull();
			});

			it("reports the written mtime from list and listTree", async () => {
				const b = await factory();
				await b.mkdir("dir");
				const top = await write(b, "a.md", "x");
				const nested = await write(b, "dir/b.md", "y");
				expect((await b.list("")).find((e) => e.path === "a.md")?.mtime).toBe(
					top.mtime,
				);
				const tree = await listTree(b);
				expect(tree.find((e) => e.path === "a.md")?.mtime).toBe(top.mtime);
				expect(tree.find((e) => e.path === "dir/b.md")?.mtime).toBe(
					nested.mtime,
				);
			});

			it("keeps non-ASCII names", async () => {
				const b = await factory();
				await write(b, "café ü.md", "x");
				expect(paths(await b.list(""))).toEqual(["café ü.md"]);
			});
		});

		describe("write preconditions", () => {
			it("creates only when expected is null", async () => {
				const b = await factory();
				await b.write("a.md", bytes("x"), { mtime: MTIME, expected: null });
				await rejectsWith(
					b.write("a.md", bytes("y"), { mtime: MTIME, expected: null }),
					ConflictError,
				);
				expect(text(await b.read("a.md"))).toBe("x");
			});

			it("overwrites when the snapshot matches", async () => {
				const b = await factory();
				const entry = await write(b, "a.md", "x");
				await b.write("a.md", bytes("y"), {
					mtime: MTIME + 5000,
					expected: entry,
				});
				expect(text(await b.read("a.md"))).toBe("y");
			});

			it("rejects a stale snapshot", async () => {
				const b = await factory();
				const stale = await write(b, "a.md", "x");
				await write(b, "a.md", "changed", MTIME + 5000);
				await rejectsWith(
					b.write("a.md", bytes("y"), { mtime: MTIME, expected: stale }),
					ConflictError,
				);
				expect(text(await b.read("a.md"))).toBe("changed");
			});

			it("rejects a snapshot when the file is missing", async () => {
				const b = await factory();
				await rejectsWith(
					b.write("a.md", bytes("y"), {
						mtime: MTIME,
						expected: { size: 1, mtime: MTIME },
					}),
					ConflictError,
				);
				expect(await b.stat("a.md")).toBeNull();
			});
		});

		describe("mkdir and list", () => {
			it("creates nested folders including parents", async () => {
				const b = await factory();
				const entry = await b.mkdir("a/b/c");
				expect(entry).toMatchObject({ path: "a/b/c", kind: "folder" });
				expect(await b.stat("a")).toMatchObject({ kind: "folder" });
				expect(await b.stat("a/b")).toMatchObject({ kind: "folder" });
			});

			it("succeeds when the folder already exists", async () => {
				const b = await factory();
				await b.mkdir("a");
				await write(b, "a/x.md", "x");
				expect(await b.mkdir("a")).toMatchObject({
					path: "a",
					kind: "folder",
				});
				expect(paths(await b.list("a"))).toEqual(["a/x.md"]);
			});

			it("rejects when a file exists at the path or a parent", async () => {
				const b = await factory();
				await write(b, "f", "x");
				await rejectsWith(b.mkdir("f"), ConflictError);
				await rejectsWith(b.mkdir("f/sub"), ConflictError);
			});

			it("lists direct children only", async () => {
				const b = await factory();
				await b.mkdir("a/b");
				await write(b, "a/x.md", "x");
				await write(b, "a/b/y.md", "y");
				await write(b, "top.md", "t");
				expect(paths(await b.list(""))).toEqual(["a", "top.md"]);
				expect(paths(await b.list("a"))).toEqual(["a/b", "a/x.md"]);
				const folder = (await b.list("a")).find((e) => e.path === "a/b");
				expect(folder).toMatchObject({ kind: "folder", size: 0 });
			});

			it("rejects listing a missing folder", async () => {
				const b = await factory();
				await rejectsWith(b.list("missing"), NotFoundError);
			});

			it("lists the whole tree", async () => {
				const b = await factory();
				await b.mkdir("a/b");
				await write(b, "a/b/y.md", "y");
				await write(b, "top.md", "t");
				expect(paths(await listTree(b))).toEqual([
					"a",
					"a/b",
					"a/b/y.md",
					"top.md",
				]);
			});
		});

		describe("rename", () => {
			it("moves a file", async () => {
				const b = await factory();
				await b.mkdir("dir");
				await write(b, "a.md", "x");
				const entry = await b.rename("a.md", "dir/b.md");
				expect(entry).toMatchObject({ path: "dir/b.md", kind: "file" });
				expect(await b.stat("a.md")).toBeNull();
				expect(text(await b.read("dir/b.md"))).toBe("x");
			});

			it("moves a folder with its subtree", async () => {
				const b = await factory();
				await b.mkdir("a/sub");
				await write(b, "a/sub/x.md", "x");
				const entry = await b.rename("a", "b");
				expect(entry).toMatchObject({ path: "b", kind: "folder" });
				expect(await b.stat("a")).toBeNull();
				expect(text(await b.read("b/sub/x.md"))).toBe("x");
				expect(paths(await listTree(b))).toEqual(["b", "b/sub", "b/sub/x.md"]);
			});

			it("renames when only the case changes", async () => {
				const b = await factory();
				await write(b, "Note.md", "x");
				await b.rename("Note.md", "note.md");
				expect(paths(await b.list(""))).toEqual(["note.md"]);
			});

			it("renames a folder with children when only the case changes", async () => {
				const b = await factory();
				await b.mkdir("Dir/Sub");
				await write(b, "Dir/Sub/x.md", "x");
				const entry = await b.rename("Dir", "dir");
				expect(entry).toMatchObject({ path: "dir", kind: "folder" });
				expect(paths(await listTree(b))).toEqual([
					"dir",
					"dir/Sub",
					"dir/Sub/x.md",
				]);
				expect(text(await b.read("dir/Sub/x.md"))).toBe("x");
			});

			it("rejects a missing source or target parent", async () => {
				const b = await factory();
				await rejectsWith(b.rename("missing.md", "b.md"), NotFoundError);
				await write(b, "a.md", "x");
				await rejectsWith(b.rename("a.md", "missing/b.md"), NotFoundError);
			});

			it("rejects an existing target", async () => {
				const b = await factory();
				await write(b, "a.md", "a");
				await write(b, "b.md", "b");
				await rejectsWith(b.rename("a.md", "b.md"), ConflictError);
				expect(text(await b.read("b.md"))).toBe("b");
			});

			it("checks the expected snapshot", async () => {
				const b = await factory();
				const stale = await write(b, "a.md", "x");
				const current = await write(b, "a.md", "changed", MTIME + 5000);
				await rejectsWith(
					b.rename("a.md", "b.md", { expected: stale }),
					ConflictError,
				);
				expect(await b.stat("b.md")).toBeNull();
				await b.rename("a.md", "b.md", { expected: current });
				expect(text(await b.read("b.md"))).toBe("changed");
			});
		});

		describe("delete", () => {
			it("deletes a file", async () => {
				const b = await factory();
				await write(b, "a.md", "x");
				await b.delete("a.md");
				expect(await b.stat("a.md")).toBeNull();
			});

			it("deletes a folder recursively", async () => {
				const b = await factory();
				await b.mkdir("a/b");
				await write(b, "a/b/x.md", "x");
				await b.delete("a");
				expect(await listTree(b)).toEqual([]);
			});

			it("deletes a folder only if empty with onlyIfEmpty", async () => {
				const b = await factory();
				await b.mkdir("a/b");
				await rejectsWith(b.delete("a", { onlyIfEmpty: true }), ConflictError);
				expect(await b.stat("a/b")).not.toBeNull();
				await b.delete("a/b", { onlyIfEmpty: true });
				expect(await b.stat("a/b")).toBeNull();
				expect(await b.stat("a")).not.toBeNull();
			});

			it("resolves when nothing exists", async () => {
				const b = await factory();
				await expect(b.delete("missing.md")).resolves.toBeUndefined();
			});

			it("checks the expected snapshot", async () => {
				const b = await factory();
				const stale = await write(b, "a.md", "x");
				const current = await write(b, "a.md", "changed", MTIME + 5000);
				await rejectsWith(b.delete("a.md", { expected: stale }), ConflictError);
				expect(await b.stat("a.md")).not.toBeNull();
				await b.delete("a.md", { expected: current });
				expect(await b.stat("a.md")).toBeNull();
			});
		});

		describe("changesSince", () => {
			const changesOf = async (b: Backend, cursor: string) => {
				const result = await b.changesSince?.(cursor);
				if (result?.type !== "changes") {
					throw new Error(`Expected changes, got ${result?.type}`);
				}
				return result;
			};
			const touched = (changes: Change[]): string[] =>
				changes.map((c) => (c.type === "deleted" ? c.path : c.entry.path));

			it("returns no changes and a cursor for null", async (ctx) => {
				const b = await factory();
				if (!b.changesSince) return ctx.skip();
				await write(b, "before.md", "x");
				const result = await b.changesSince(null);
				expect(result).toMatchObject({ type: "changes", changes: [] });
			});

			it("reports writes, moves and deletes after the cursor", async (ctx) => {
				const b = await factory();
				if (!b.changesSince) return ctx.skip();
				await write(b, "before.md", "x");
				const start = await b.changesSince(null);
				if (start.type !== "changes") throw new Error("expected changes");

				await write(b, "new.md", "n");
				const first = await changesOf(b, start.cursor);
				expect(touched(first.changes)).toContain("new.md");
				expect(touched(first.changes)).not.toContain("before.md");

				await b.rename("new.md", "moved.md");
				await b.delete("before.md");
				const second = await changesOf(b, first.cursor);
				expect(touched(second.changes)).toContain("moved.md");
				const oldPathGone = second.changes.some(
					(c) =>
						(c.type === "moved" &&
							c.from === "new.md" &&
							c.entry.path === "moved.md") ||
						(c.type === "deleted" && c.path === "new.md"),
				);
				expect(oldPathGone).toBe(true);
				expect(second.changes).toContainEqual({
					type: "deleted",
					path: "before.md",
					kind: "file",
				});

				const third = await changesOf(b, second.cursor);
				expect(third.changes).toEqual([]);
			});

			it("returns reset for an unknown cursor", async (ctx) => {
				const b = await factory();
				if (!b.changesSince) return ctx.skip();
				expect(await b.changesSince("not-a-cursor")).toEqual({
					type: "reset",
				});
			});
		});
	});
}
