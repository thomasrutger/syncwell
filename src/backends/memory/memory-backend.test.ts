import { describe, expect, it, vi } from "vitest";
import { ConflictError, InvalidPathError, NetworkError } from "../backend";
import { runBackendContractTests } from "../contract.test-helpers";
import { MemoryBackend } from "./memory-backend";

const bytes = (text: string): ArrayBuffer =>
	new TextEncoder().encode(text).buffer as ArrayBuffer;

const cleaned: MemoryBackend[] = [];
runBackendContractTests("MemoryBackend", () => new MemoryBackend(), {
	cleanup: (b) => {
		cleaned.push(b as MemoryBackend);
	},
	timeoutMs: 1000,
});

runBackendContractTests(
	"MemoryBackend (1 s precision, no revisions, no fast paths)",
	() =>
		new MemoryBackend({
			mtimePrecisionMs: 1000,
			revisions: false,
			listAll: false,
			changes: false,
		}),
);

describe("MemoryBackend", () => {
	it("runs the contract cleanup for each created backend", () => {
		expect(cleaned.length).toBeGreaterThan(30);
	});

	it("rounds mtimes down to the configured precision", async () => {
		const b = new MemoryBackend({ mtimePrecisionMs: 2000 });
		const entry = await b.write("a.md", bytes("x"), { mtime: 5999 });
		expect(entry.mtime).toBe(4000);
		expect(b.mtimePrecisionMs).toBe(2000);
	});

	it("omits revisions when disabled and compares size and mtime", async () => {
		const b = new MemoryBackend({ revisions: false });
		const entry = await b.write("a.md", bytes("x"), { mtime: 1000 });
		expect(entry.revision).toBeUndefined();
		await b.write("a.md", bytes("yy"), { mtime: 1000, expected: entry });
		await expect(
			b.write("a.md", bytes("z"), { mtime: 1000, expected: entry }),
		).rejects.toBeInstanceOf(ConflictError);
	});

	it("omits the optional fast paths when disabled", () => {
		const b = new MemoryBackend({ listAll: false, changes: false });
		expect(b.listAll).toBeUndefined();
		expect(b.changesSince).toBeUndefined();
	});

	it("rejects paths that are not normalised", async () => {
		const b = new MemoryBackend();
		await expect(b.stat("/a.md")).rejects.toBeInstanceOf(InvalidPathError);
		await expect(b.delete("")).rejects.toBeInstanceOf(InvalidPathError);
	});

	it("does not share buffers with callers", async () => {
		const b = new MemoryBackend();
		const data = new Uint8Array([1, 2, 3]);
		await b.write("a.bin", data.buffer, { mtime: 0 });
		data[0] = 9;
		new Uint8Array(await b.read("a.bin"))[1] = 9;
		expect([...new Uint8Array(await b.read("a.bin"))]).toEqual([1, 2, 3]);
	});

	it("records deleted items in the trash", async () => {
		const b = new MemoryBackend({ now: () => 42 });
		await b.mkdir("dir");
		await b.write("dir/a.md", bytes("x"), { mtime: 1000 });
		await b.delete("dir");
		expect(b.trash).toHaveLength(1);
		const [item] = b.trash;
		expect(item?.entry).toMatchObject({ path: "dir", kind: "folder" });
		expect(item?.deletedAt).toBe(42);
		expect(item?.descendants.map((d) => d.entry.path)).toEqual(["dir/a.md"]);
		const data = item?.descendants[0]?.data;
		expect(data && new TextDecoder().decode(data)).toBe("x");
	});

	it("keeps id and revision when moving a file", async () => {
		const b = new MemoryBackend();
		const before = await b.write("a.md", bytes("x"), { mtime: 0 });
		const after = await b.rename("a.md", "b.md");
		expect(after.id).toBe(before.id);
		expect(after.revision).toBe(before.revision);
	});

	it("rejects moving a folder into itself", async () => {
		const b = new MemoryBackend();
		await b.mkdir("a");
		await expect(b.rename("a", "a/b")).rejects.toBeInstanceOf(InvalidPathError);
	});

	describe("changesSince", () => {
		it("reports changes in order with their entries", async () => {
			const b = new MemoryBackend();
			const start = await b.changesSince?.(null);
			if (start?.type !== "changes") throw new Error("expected changes");
			await b.mkdir("d");
			const written = await b.write("d/a.md", bytes("x"), { mtime: 0 });
			await b.rename("d", "e");
			await b.delete("e");
			expect(await b.changesSince?.(start.cursor)).toEqual({
				type: "changes",
				cursor: expect.any(String),
				changes: [
					{ type: "changed", entry: expect.objectContaining({ path: "d" }) },
					{ type: "changed", entry: written },
					{
						type: "moved",
						from: "d",
						entry: expect.objectContaining({ path: "e" }),
					},
					{ type: "deleted", path: "e", kind: "folder" },
				],
			});
		});

		it("resets after cursors expire", async () => {
			const b = new MemoryBackend();
			const start = await b.changesSince?.(null);
			if (start?.type !== "changes") throw new Error("expected changes");
			b.expireCursors();
			expect(await b.changesSince?.(start.cursor)).toEqual({ type: "reset" });
			const fresh = await b.changesSince?.(null);
			expect(fresh).toMatchObject({ type: "changes", changes: [] });
		});

		it("resets for a cursor from the future", async () => {
			const b = new MemoryBackend();
			expect(await b.changesSince?.("0:5")).toEqual({ type: "reset" });
		});
	});

	describe("fault injection", () => {
		it("fails the next N calls of an operation without changing state", async () => {
			const b = new MemoryBackend();
			const error = new NetworkError("offline");
			b.failNext("write", error, 2);
			const write = () => b.write("a.md", bytes("x"), { mtime: 0 });
			await expect(write()).rejects.toBe(error);
			await expect(write()).rejects.toBe(error);
			expect(await b.stat("a.md")).toBeNull();
			await expect(write()).resolves.toMatchObject({ path: "a.md" });
			expect(b.calls("write")).toBe(3);
		});

		it("only affects the given operation", async () => {
			const b = new MemoryBackend();
			b.failNext("read", new NetworkError("offline"));
			await expect(b.stat("")).resolves.not.toBeNull();
			await expect(b.read("x")).rejects.toBeInstanceOf(NetworkError);
		});

		it("delays operations", async () => {
			vi.useFakeTimers();
			try {
				const b = new MemoryBackend();
				b.setDelay("*", 1000);
				let done = false;
				const pending = b.stat("").then(() => {
					done = true;
				});
				await vi.advanceTimersByTimeAsync(999);
				expect(done).toBe(false);
				await vi.advanceTimersByTimeAsync(1);
				await pending;
				expect(done).toBe(true);
				b.clearFaults();
				await expect(b.stat("")).resolves.not.toBeNull();
			} finally {
				vi.useRealTimers();
			}
		});
	});
});
