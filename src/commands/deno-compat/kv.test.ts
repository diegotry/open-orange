import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// The shim runs inside a Worker. Here `cloudflare:workers` is a stand-in whose `env.DENO_KV` is an
// in-memory Durable Object namespace: each call passes through structured clone, as Workers RPC does,
// and storage is a sorted map with Cloudflare's synchronous KV API. The e2e test in
// tests/migrate/orange-migrate-deno.test.ts runs the same code on Orange's real storage.
registerHooks({
	resolve(specifier, context, next) {
		if (specifier !== "cloudflare:workers") return next(specifier, context);
		const source = "export const env = {}; export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
		return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
	},
});

const { env } = (await import("cloudflare:workers" as string)) as { env: Record<string, unknown> };
const { DenoKvStore } = await import("./kv.ts");
const { Deno, workerFor } = await import("./deno.ts");

class MemoryStorage {
	#data = new Map<string, unknown>();
	kv = {
		delete: (key: string) => this.#data.delete(key),
		get: (key: string) => structuredClone(this.#data.get(key)),
		list: (options: { end?: string; limit?: number; reverse?: boolean; start?: string; startAfter?: string }) => {
			const keys = [...this.#data.keys()]
				.sort()
				.filter((key) => (options.start === undefined || key >= options.start) && (options.startAfter === undefined || key > options.startAfter) && (options.end === undefined || key < options.end));
			if (options.reverse === true) keys.reverse();
			return keys.slice(0, options.limit ?? Number.POSITIVE_INFINITY).map((key) => [key, structuredClone(this.#data.get(key))]);
		},
		put: (key: string, value: unknown) => void this.#data.set(key, structuredClone(value)),
	};
	transactionSync<T>(closure: () => T): T {
		const saved = new Map(this.#data);
		try {
			return closure();
		} catch (error) {
			this.#data = saved;
			throw error;
		}
	}
}

const objects = new Map<string, object>();
env.DENO_KV = {
	get(name: string) {
		const object = objects.get(name) ?? new DenoKvStore({ storage: new MemoryStorage() } as never, env as never);
		objects.set(name, object);
		return new Proxy({}, { get: (_, method: string) => async (...args: unknown[]) => structuredClone(await (object as Record<string, (...a: unknown[]) => unknown>)[method]?.(...structuredClone(args))) });
	},
	idFromName: (name: string) => name,
};

// Runs `body` inside a request, as the app's Deno.serve handler.
async function inRequest<T>(body: () => Promise<T>): Promise<T> {
	let result: T | undefined;
	Deno.serve(async () => {
		result = await body();
		return new Response(null, { status: 204 });
	});
	await workerFor().fetch(new Request("https://app.test/"));
	return result as T;
}

let databases = 0;
const openKv = () => Deno.openKv(`db-${(databases += 1)}`);

async function keys(iterator: AsyncIterable<{ key: readonly unknown[] }>): Promise<unknown[]> {
	const found: unknown[] = [];
	for await (const entry of iterator) found.push(entry.key.at(-1));
	return found;
}

// Runs first: once a request has run, the Worker's modules have loaded.
test("KV I/O while the modules load fails with an error that says to move it into a handler", async () => {
	const kv = await openKv();
	await assert.rejects(kv.get(["seed"]), /module scope.*handler/);
	await inRequest(async () => assert.equal((await kv.get(["seed"])).value, null));
});

test("list() returns keys in Deno KV's order across every key part type", async () => {
	const parts = [true, false, 1.5, -1.5, 0, -0, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2, 0n, -1n, 1n, 255n, 256n, -256n, 2n ** 70n, -(2n ** 70n), "", "a", "b", "ab", "\u0000", "é", new Uint8Array([]), new Uint8Array([0]), new Uint8Array([1]), new Uint8Array([0, 1])];
	const order = await inRequest(async () => {
		const kv = await openKv();
		for (const [index, part] of parts.entries()) await kv.set(["k", part], index);
		const values: unknown[] = [];
		for await (const entry of kv.list({ prefix: ["k"] })) values.push(entry.value);
		return values;
	});
	// The order Deno 2.2.12 lists the same keys in.
	assert.deepEqual(order, [23, 24, 26, 25, 17, 21, 18, 20, 19, 22, 16, 14, 10, 9, 11, 12, 13, 15, 7, 3, 5, 4, 2, 8, 6, 1, 0]);
});

test("list() pages forward and in reverse with Deno's cursors, and a cursor never reaches past the selector", async () => {
	await inRequest(async () => {
		const kv = await openKv();
		for (const id of [1, 2, 3, 4, 5, 6]) await kv.set(["n", id], id);
		await kv.set(["m", 1], "before");
		await kv.set(["o", 1], "after");

		assert.throws(() => kv.list({ prefix: ["n"] }).cursor, /before first iteration/);
		const first = kv.list({ prefix: ["n"] }, { limit: 2 });
		assert.deepEqual(await keys(first), [1, 2]);
		// Deno's cursor for ["n", 2] under the prefix ["n"].
		assert.equal(first.cursor, "IcAAAAAAAAAA");
		const rest = kv.list({ prefix: ["n"] }, { batchSize: 1, cursor: first.cursor });
		assert.deepEqual(await keys(rest), [3, 4, 5, 6]);
		assert.equal(rest.cursor, "");

		const back = kv.list({ prefix: ["n"] }, { limit: 2, reverse: true });
		assert.deepEqual(await keys(back), [6, 5]);
		assert.deepEqual(await keys(kv.list({ prefix: ["n"] }, { cursor: back.cursor, reverse: true })), [4, 3, 2, 1]);

		assert.deepEqual(await keys(kv.list({ end: ["n", 5], start: ["n", 2] }, { batchSize: 1 })), [2, 3, 4]);
		assert.deepEqual(await keys(kv.list({ prefix: ["n"], start: undefined } as never)), [1, 2, 3, 4, 5, 6]);

		const wide = kv.list({ prefix: ["n"] }, { limit: 1 });
		await keys(wide);
		await assert.rejects(keys(kv.list({ prefix: ["n"], start: ["n", 3] }, { cursor: wide.cursor })), /cursor out of bounds/);
		const wideBack = kv.list({ prefix: ["n"] }, { limit: 1, reverse: true });
		await keys(wideBack);
		await assert.rejects(keys(kv.list({ end: ["n", 3], prefix: ["n"] }, { cursor: wideBack.cursor, reverse: true })), /cursor out of bounds/);
		await assert.rejects(keys(kv.list({ prefix: ["n"] }, { cursor: "!!" })), /invalid cursor/);

		// Deno pads its cursors: ["s", "ab"] under the prefix ["s"].
		await kv.set(["s", "ab"], 1);
		await kv.set(["s", "abc"], 2);
		const padded = kv.list({ prefix: ["s"] }, { limit: 1 });
		await keys(padded);
		assert.equal(padded.cursor, "AmFiAA==");
		assert.deepEqual(await keys(kv.list({ prefix: ["s"] }, { cursor: padded.cursor })), ["abc"]);
	});
});

test("atomic() stores each value as it was at set(), applies all or nothing, and checks mutate() as the typed methods do", async () => {
	await inRequest(async () => {
		const kv = await openKv();
		const value = { count: 1 };
		const pending = kv.atomic().set(["snapshot"], value);
		value.count = 2;
		await pending.commit();
		assert.deepEqual((await kv.get(["snapshot"])).value, { count: 1 });

		const stale = await kv.get(["snapshot"]);
		await kv.set(["snapshot"], "newer");
		assert.deepEqual(await kv.atomic().check(stale).set(["lost"], 1).commit(), { ok: false });
		assert.equal((await kv.get(["lost"])).versionstamp, null);

		await kv.atomic().sum(["n"], (1n << 64n) - 1n).sum(["n"], 2n).min(["low"], 5n).min(["low"], 3n).max(["high"], 3n).max(["high"], 5n).commit();
		const [n, low, high] = await kv.getMany([["n"], ["low"], ["high"]]);
		assert.deepEqual([n.value, low.value, high.value].map((entry) => (entry as { value: bigint }).value), [1n, 3n, 5n]);

		await assert.rejects(kv.atomic().set(["untouched"], 1).sum(["snapshot"], 1n).commit(), /non-U64/);
		assert.equal((await kv.get(["untouched"])).versionstamp, null);

		// Keys are copied when queued, as values are.
		const key: [string] = ["queued"];
		const bytes = new Uint8Array([1]);
		const checked: [string] = ["checked"];
		await kv.set(checked, 1);
		const { versionstamp } = await kv.get(checked);
		const queued = kv.atomic().check({ key: checked, versionstamp }).set(key, 1).set(["bytes", bytes], 1).delete(["snapshot"]);
		key[0] = "moved";
		bytes[0] = 2;
		checked[0] = "other";
		assert.deepEqual((await queued.commit()).ok, true);
		assert.equal((await kv.get(["queued"])).value, 1);
		assert.equal((await kv.get(["moved"])).versionstamp, null);
		assert.equal((await kv.get(["bytes", new Uint8Array([1])])).value, 1);

		const atomic = kv.atomic();
		assert.throws(() => atomic.mutate({ key: ["x"], type: "bogus", value: new Deno.KvU64(1n) } as never), /Invalid mutation type/);
		assert.throws(() => atomic.mutate({ key: "x", type: "sum", value: new Deno.KvU64(1n) } as never), TypeError);
		assert.throws(() => atomic.mutate({ key: ["x"], type: "sum", value: -1n } as never), RangeError);
	});
});

test("Deno.serve's onError answers a thrown handler, and info.completed settles after an async onError returns", async () => {
	const order: string[] = [];
	Deno.serve(
		{
			async onError() {
				await new Promise((resolve) => setImmediate(resolve));
				order.push("onError returned");
				return new Response("handled", { status: 500 });
			},
		},
		(_request, info) => {
			void info.completed.then(() => order.push("completed"));
			throw new Error("boom");
		},
	);
	const response = await workerFor().fetch(new Request("https://app.test/"));
	assert.equal(await response.text(), "handled");
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(order, ["onError returned", "completed"]);
});
