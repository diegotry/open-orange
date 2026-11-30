// Written by `orange migrate deno`.
// Deno KV on a SQLite-backed Durable Object. Each database (the path given to Deno.openKv, or
// "default") is one object, so reads and atomic commits are strongly consistent, as on Deno Deploy.
import { DurableObject, env } from "cloudflare:workers";

export type KvKeyPart = Uint8Array | string | number | bigint | boolean;
export type KvKey = readonly KvKeyPart[];

export interface KvEntry<T = unknown> {
	key: KvKey;
	value: T;
	versionstamp: string;
}

export interface KvEntryMaybe<T = unknown> {
	key: KvKey;
	value: T | null;
	versionstamp: string | null;
}

export type KvListSelector =
	| { prefix: KvKey }
	| { prefix: KvKey; start: KvKey }
	| { prefix: KvKey; end: KvKey }
	| { start: KvKey; end: KvKey };

export interface KvListOptions {
	batchSize?: number;
	consistency?: "strong" | "eventual";
	cursor?: string;
	limit?: number;
	reverse?: boolean;
}

export type KvCommitResult = { ok: true; versionstamp: string } | { ok: false };

const maxU64 = (1n << 64n) - 1n;

export class KvU64 {
	readonly value: bigint;
	constructor(value: bigint) {
		if (typeof value !== "bigint") throw new TypeError("Value must be a bigint");
		if (value < 0n || value > maxU64) throw new RangeError("Value must fit in an unsigned 64-bit integer");
		this.value = value;
	}
	valueOf(): bigint {
		return this.value;
	}
	toString(): string {
		return this.value.toString();
	}
}

interface StoredEntry {
	expiresAt: number | null;
	key: KvKey;
	u64: boolean;
	value: unknown;
	versionstamp: string;
}

type Mutation =
	| { expireIn?: number; key: KvKey; type: "set"; u64: boolean; value: unknown }
	| { key: KvKey; type: "delete" }
	| { key: KvKey; type: "max" | "min" | "sum"; value: bigint };

// Encoded keys: `start` is inclusive and `end` exclusive.
interface ListRange {
	end: string;
	limit: number;
	reverse: boolean;
	start: string;
}

// Deno KV's key encoding, so list() returns keys in Deno's order.
// https://github.com/denoland/denokv/blob/fdac3a9d11293df23e5532f9e24b5abbb32459f1/proto/codec.rs#L7-L64
function encodeKey(key: KvKey): string {
	if (!Array.isArray(key)) throw new TypeError("A Deno KV key must be an array");
	const bytes: number[] = [];
	const pushEscaped = (data: Uint8Array): void => {
		for (const byte of data) {
			bytes.push(byte);
			if (byte === 0) bytes.push(0xff);
		}
		bytes.push(0);
	};
	for (const part of key) {
		if (part instanceof Uint8Array) {
			bytes.push(0x01);
			pushEscaped(part);
		} else if (typeof part === "string") {
			bytes.push(0x02);
			pushEscaped(new TextEncoder().encode(part));
		} else if (typeof part === "bigint") {
			pushBigint(bytes, part);
		} else if (typeof part === "number") {
			const view = new DataView(new ArrayBuffer(8));
			view.setFloat64(0, Number.isNaN(part) ? Number.NaN : part);
			const raw = new Uint8Array(view.buffer);
			const negative = (raw[0] ?? 0) & 0x80;
			bytes.push(0x21, ...raw.map((byte, index) => (negative ? byte ^ 0xff : index === 0 ? byte ^ 0x80 : byte)));
		} else if (typeof part === "boolean") {
			bytes.push(part ? 0x27 : 0x26);
		} else {
			throw new TypeError(`A Deno KV key part must be a Uint8Array, string, number, bigint, or boolean, not ${typeof part}`);
		}
	}
	return bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// https://github.com/denoland/denokv/blob/fdac3a9d11293df23e5532f9e24b5abbb32459f1/proto/codec.rs#L139-L171
function pushBigint(bytes: number[], value: bigint): void {
	if (value === 0n) {
		bytes.push(0x14);
		return;
	}
	let magnitude = value < 0n ? -value : value;
	const digits: number[] = [];
	while (magnitude > 0n) {
		digits.unshift(Number(magnitude & 0xffn));
		magnitude >>= 8n;
	}
	const length = digits.length;
	if (value > 0n) {
		bytes.push(...(length <= 8 ? [0x14 + length] : [0x1d, length]), ...digits);
	} else {
		bytes.push(...(length <= 8 ? [0x14 - length] : [0x0b, length ^ 0xff]), ...digits.map((digit) => digit ^ 0xff));
	}
}

function isExpired(entry: StoredEntry): boolean {
	return entry.expiresAt !== null && entry.expiresAt <= Date.now();
}

interface SyncKv {
	delete(key: string): boolean;
	get(key: string): unknown;
	list(options: { end?: string; limit?: number; reverse?: boolean; start?: string; startAfter?: string }): Iterable<[string, unknown]>;
	put(key: string, value: unknown): void;
}

interface DenoKvStorage {
	kv: SyncKv;
	transactionSync<T>(closure: () => T): T;
}

export class DenoKvStore extends DurableObject {
	#storage(): DenoKvStorage {
		return (this.ctx as unknown as { storage: DenoKvStorage }).storage;
	}

	#current(encoded: string): StoredEntry | null {
		const kv = this.#storage().kv;
		const entry = kv.get(encoded) as StoredEntry | undefined;
		if (entry === undefined) return null;
		if (!isExpired(entry)) return entry;
		kv.delete(encoded);
		return null;
	}

	read(keys: KvKey[]): (StoredEntry | null)[] {
		return keys.map((key) => this.#current(encodeKey(key)));
	}

	list(range: ListRange): [string, StoredEntry][] {
		const kv = this.#storage().kv;
		const found: [string, StoredEntry][] = [];
		let { end, start } = range;
		while (found.length < range.limit) {
			const wanted = range.limit - found.length;
			const page = [...kv.list({ end, limit: wanted, reverse: range.reverse, start })] as [string, StoredEntry][];
			for (const [encoded, entry] of page) {
				if (isExpired(entry)) kv.delete(encoded);
				else found.push([encoded, entry]);
			}
			const last = page.at(-1)?.[0];
			if (page.length < wanted || last === undefined) break;
			if (range.reverse) end = last;
			else start = afterKey(last);
		}
		return found;
	}

	commit(checks: { key: KvKey; versionstamp: string | null }[], mutations: Mutation[]): KvCommitResult {
		const storage = this.#storage();
		return storage.transactionSync(() => {
			for (const check of checks) {
				if ((this.#current(encodeKey(check.key))?.versionstamp ?? null) !== check.versionstamp) return { ok: false };
			}
			const next = ((storage.kv.get("~versionstamp") as number | undefined) ?? 0) + 1;
			storage.kv.put("~versionstamp", next);
			const versionstamp = next.toString(16).padStart(20, "0");
			for (const mutation of mutations) {
				const encoded = encodeKey(mutation.key);
				if (mutation.type === "delete") {
					storage.kv.delete(encoded);
					continue;
				}
				if (mutation.type === "set") {
					const expiresAt = mutation.expireIn === undefined ? null : Date.now() + mutation.expireIn;
					storage.kv.put(encoded, { expiresAt, key: mutation.key, u64: mutation.u64, value: mutation.value, versionstamp });
					continue;
				}
				const current = this.#current(encoded);
				if (current !== null && !current.u64) {
					throw new TypeError(`Failed to perform '${mutation.type}' mutation on a non-U64 value in the database`);
				}
				const previous = current?.value as bigint | undefined;
				const value =
					previous === undefined
						? mutation.value
						: mutation.type === "sum"
							? (previous + mutation.value) & maxU64
							: mutation.type === "min"
								? (previous < mutation.value ? previous : mutation.value)
								: previous > mutation.value
									? previous
									: mutation.value;
				storage.kv.put(encoded, { expiresAt: null, key: mutation.key, u64: true, value, versionstamp });
			}
			return { ok: true, versionstamp };
		});
	}
}

interface DenoKvStub {
	commit(checks: { key: KvKey; versionstamp: string | null }[], mutations: Mutation[]): Promise<KvCommitResult>;
	list(range: ListRange): Promise<[string, StoredEntry][]>;
	read(keys: KvKey[]): Promise<(StoredEntry | null)[]>;
}

interface DenoKvNamespace {
	get(id: unknown): DenoKvStub;
	idFromName(name: string): unknown;
}

// The first encoded key after `encoded`: no key sorts between them.
function afterKey(encoded: string): string {
	return `${encoded}00`;
}

// Set by the Worker's handlers in deno.ts. Workers allow storage I/O only inside a handler, and
// without this check a call at module scope fails with an error about Durable Objects instead.
let handlerStarted = false;
export function startHandling(): void {
	handlerStarted = true;
}

function unsupported(feature: string): Error {
	return new Error(`Deno KV ${feature} does not run on Workers. Use Cloudflare Queues or a Durable Object alarm instead.`);
}

function toEntry<T>(entry: StoredEntry): KvEntry<T> {
	return { key: entry.key, value: (entry.u64 ? new KvU64(entry.value as bigint) : entry.value) as T, versionstamp: entry.versionstamp };
}

// A copy of a valid key, so a change to the caller's array or bytes after a call does not reach
// the commit, as in Deno, which serializes the key when it is queued.
function copyKey(key: KvKey): KvKey {
	encodeKey(key);
	return key.map((part) => (part instanceof Uint8Array ? part.slice() : part));
}

function toU64(value: KvU64 | bigint): bigint {
	return value instanceof KvU64 ? value.value : new KvU64(value).value;
}

export class AtomicOperation {
	#checks: { key: KvKey; versionstamp: string | null }[] = [];
	#mutations: Mutation[] = [];
	#store: () => DenoKvStub;

	constructor(store: () => DenoKvStub) {
		this.#store = store;
	}

	check(...checks: { key: KvKey; versionstamp: string | null }[]): this {
		for (const check of checks) this.#checks.push({ key: copyKey(check.key), versionstamp: check.versionstamp });
		return this;
	}

	mutate(...mutations: ({ key: KvKey; type: "delete" } | { expireIn?: number; key: KvKey; type: "set"; value: unknown } | { key: KvKey; type: "max" | "min" | "sum"; value: KvU64 })[]): this {
		for (const mutation of mutations) {
			switch (mutation.type) {
				case "delete":
					this.delete(mutation.key);
					break;
				case "set":
					this.set(mutation.key, mutation.value, { expireIn: mutation.expireIn });
					break;
				case "max":
				case "min":
				case "sum":
					this.#numeric(mutation.type, mutation.key, mutation.value);
					break;
				default:
					throw new TypeError("Invalid mutation type");
			}
		}
		return this;
	}

	// Deno serializes the value here, so a later change to it does not reach the commit.
	set(key: KvKey, value: unknown, options?: { expireIn?: number }): this {
		const u64 = value instanceof KvU64;
		this.#mutations.push({ expireIn: options?.expireIn, key: copyKey(key), type: "set", u64, value: u64 ? value.value : structuredClone(value) });
		return this;
	}

	delete(key: KvKey): this {
		this.#mutations.push({ key: copyKey(key), type: "delete" });
		return this;
	}

	sum(key: KvKey, n: bigint | KvU64): this {
		return this.#numeric("sum", key, n);
	}

	min(key: KvKey, n: bigint | KvU64): this {
		return this.#numeric("min", key, n);
	}

	max(key: KvKey, n: bigint | KvU64): this {
		return this.#numeric("max", key, n);
	}

	#numeric(type: "max" | "min" | "sum", key: KvKey, n: bigint | KvU64): this {
		this.#mutations.push({ key: copyKey(key), type, value: toU64(n) });
		return this;
	}

	enqueue(): this {
		throw unsupported("enqueue()");
	}

	commit(): Promise<KvCommitResult> {
		return this.#store().commit(this.#checks, this.#mutations);
	}
}

// Deno's cursor: the last key's bytes after the selector's common prefix, in padded base64url.
// https://github.com/denoland/deno/blob/81da8139af85a0cb7efa9050ae6b5461b3614077/ext/kv/lib.rs#L824-L834
function encodeCursor(commonPrefix: string, encoded: string): string {
	const hex = encoded.slice(commonPrefix.length);
	let binary = "";
	for (let index = 0; index < hex.length; index += 2) binary += String.fromCharCode(Number.parseInt(hex.slice(index, index + 2), 16));
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_");
}

function decodeCursor(cursor: string): string {
	if (!/^[A-Za-z0-9_-]*={0,2}$/.test(cursor) || cursor.length % 4 !== 0) throw new TypeError("invalid cursor");
	const binary = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
	return [...binary].map((character) => character.charCodeAt(0).toString(16).padStart(2, "0")).join("");
}

function commonHexPrefix(a: string, b: string): string {
	let length = 0;
	while (length + 2 <= Math.min(a.length, b.length) && a.slice(length, length + 2) === b.slice(length, length + 2)) length += 2;
	return a.slice(0, length);
}

interface Selector {
	commonPrefix: string;
	end: string;
	start: string;
}

// As Deno does: `prefix` with at most one of `start` and `end`, or both `start` and `end`. A key
// that is `undefined` counts as absent.
function parseSelector(selector: KvListSelector): Selector {
	const { end, prefix, start } = selector as { end?: KvKey; prefix?: KvKey; start?: KvKey };
	if (prefix !== undefined) {
		if (start !== undefined && end !== undefined) throw new TypeError("Selector can not specify both 'start' and 'end' key when specifying 'prefix'");
		const encoded = encodeKey(prefix);
		return { commonPrefix: encoded, end: end === undefined ? `${encoded}ff` : encodeKey(end), start: start === undefined ? `${encoded}00` : encodeKey(start) };
	}
	if (start === undefined || end === undefined) throw new TypeError("Selector must specify either 'prefix' or both 'start' and 'end' key");
	const [from, to] = [encodeKey(start), encodeKey(end)];
	return { commonPrefix: commonHexPrefix(from, to), end: to, start: from };
}

// A cursor only narrows the selector's range. One from outside it is refused, as in Deno.
// https://github.com/denoland/deno/blob/81da8139af85a0cb7efa9050ae6b5461b3614077/ext/kv/lib.rs#L835-L882
function rangeFor(selector: Selector, reverse: boolean, cursor: string | undefined): Omit<ListRange, "limit"> {
	if (cursor === undefined || cursor === "") return { end: selector.end, reverse, start: selector.start };
	const last = selector.commonPrefix + decodeCursor(cursor);
	const range = reverse ? { end: last, reverse, start: selector.start } : { end: selector.end, reverse, start: afterKey(last) };
	if (range.start < selector.start || range.end > selector.end) throw new TypeError("cursor out of bounds");
	return range;
}

export class KvListIterator<T> implements AsyncIterableIterator<KvEntry<T>> {
	#buffer: [string, StoredEntry][] = [];
	#cursor: string | undefined;
	#done = false;
	#range: Omit<ListRange, "limit"> | undefined;
	#remaining: number;
	#batchSize: number;
	#selector: Selector;
	#options: KvListOptions;
	#store: () => DenoKvStub;

	constructor(store: () => DenoKvStub, selector: KvListSelector, options: KvListOptions) {
		this.#store = store;
		this.#selector = parseSelector(selector);
		this.#options = options;
		this.#remaining = options.limit ?? Number.POSITIVE_INFINITY;
		this.#batchSize = options.batchSize ?? Math.min(options.limit ?? 500, 500);
	}

	get cursor(): string {
		if (this.#cursor === undefined) throw new Error("Cannot get cursor before first iteration");
		return this.#cursor;
	}

	async next(): Promise<IteratorResult<KvEntry<T>, undefined>> {
		if (this.#remaining <= 0) return { done: true, value: undefined };
		if (this.#buffer.length === 0 && !this.#done) {
			this.#range ??= rangeFor(this.#selector, this.#options.reverse === true, this.#options.cursor);
			const limit = Math.min(this.#remaining, this.#batchSize);
			this.#buffer = await this.#store().list({ ...this.#range, limit });
			if (this.#buffer.length < limit) this.#done = true;
			const last = this.#buffer.at(-1)?.[0];
			if (last !== undefined) this.#range = this.#range.reverse ? { ...this.#range, end: last } : { ...this.#range, start: afterKey(last) };
		}
		const next = this.#buffer.shift();
		if (next === undefined) {
			this.#cursor = "";
			return { done: true, value: undefined };
		}
		this.#remaining -= 1;
		this.#cursor = encodeCursor(this.#selector.commonPrefix, next[0]);
		return { done: false, value: toEntry<T>(next[1]) };
	}

	[Symbol.asyncIterator](): this {
		return this;
	}
}

export class Kv {
	#name: string;

	constructor(name: string) {
		this.#name = name;
	}

	#store = (): DenoKvStub => {
		if (!handlerStarted) {
			throw new Error("Deno KV was called at module scope, while the Worker's modules load. Workers allow storage calls only inside a handler: move it into the Deno.serve handler or a Deno.cron job.");
		}
		const namespace = (env as Record<string, unknown>).DENO_KV as DenoKvNamespace | undefined;
		if (namespace === undefined) {
			throw new Error("Deno KV needs the DENO_KV Durable Object binding in wrangler.jsonc. Run `orange migrate deno` again to add it.");
		}
		return namespace.get(namespace.idFromName(this.#name));
	};

	async get<T = unknown>(key: KvKey, _options?: { consistency?: "strong" | "eventual" }): Promise<KvEntryMaybe<T>> {
		const [entry] = await this.getMany<[T]>([key]);
		return entry as KvEntryMaybe<T>;
	}

	async getMany<T extends readonly unknown[]>(keys: readonly KvKey[], _options?: { consistency?: "strong" | "eventual" }): Promise<{ [K in keyof T]: KvEntryMaybe<T[K]> }> {
		for (const key of keys) encodeKey(key);
		const entries = await this.#store().read([...keys]);
		return entries.map((entry, index) => (entry === null ? { key: keys[index], value: null, versionstamp: null } : toEntry(entry))) as { [K in keyof T]: KvEntryMaybe<T[K]> };
	}

	async set(key: KvKey, value: unknown, options?: { expireIn?: number }): Promise<{ ok: true; versionstamp: string }> {
		return (await this.atomic().set(key, value, options).commit()) as { ok: true; versionstamp: string };
	}

	async delete(key: KvKey): Promise<void> {
		await this.atomic().delete(key).commit();
	}

	list<T = unknown>(selector: KvListSelector, options: KvListOptions = {}): KvListIterator<T> {
		return new KvListIterator<T>(this.#store, selector, options);
	}

	atomic(): AtomicOperation {
		return new AtomicOperation(this.#store);
	}

	enqueue(): Promise<never> {
		return Promise.reject(unsupported("enqueue()"));
	}

	// Deno's promise settles when the database closes. Here no message ever arrives.
	listenQueue(_handler: (message: unknown) => unknown): Promise<void> {
		console.error(unsupported("listenQueue()").message);
		return new Promise(() => {});
	}

	watch(): never {
		throw unsupported("watch()");
	}

	close(): void {}

	[Symbol.dispose](): void {}
}

export function openKv(path?: string): Promise<Kv> {
	return Promise.resolve(new Kv(path === undefined || path === "" ? "default" : path));
}
