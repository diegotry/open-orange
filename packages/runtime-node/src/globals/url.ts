import { URL as NodeURL } from "node:url";
import { inspect, TextDecoder } from "node:util";

import { Blob } from "./native.js";

// URL, URLSearchParams and (in url-pattern.ts) URLPattern mirror workerd's
// standard C++ classes, as a Worker observes them: JSG constructors and
// prototypes, JSG's error messages, and an own query list that stays live
// with its URL. Node.js's ada-backed URL parses and serializes.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/url-standard.h#L85-L220

// Captured so that Worker code that patches built-ins cannot change URL
// behavior, as with workerd's C++.
const ReflectApply = Reflect.apply;
const ReflectGet = Reflect.get;
const ObjectDefineProperty = Object.defineProperty;
const ObjectSetPrototypeOf = Object.setPrototypeOf;
const ArrayPrototype = Array.prototype;
const StringPrototypeCharCodeAt = String.prototype.charCodeAt;
const StringPrototypeSlice = String.prototype.slice;
const StringPrototypeToWellFormed = String.prototype.toWellFormed;
const IteratorPrototype: object = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));

function codeUnitAt(value: string, index: number): number {
	return ReflectApply(StringPrototypeCharCodeAt, value, [index]);
}

function sliceString(value: string, start: number, end: number): string {
	return ReflectApply(StringPrototypeSlice, value, [start, end]);
}

/** WebIDL USVString conversion: a Symbol throws and a lone surrogate becomes U+FFFD. */
export function toUSVString(value: unknown): string {
	return ReflectApply(StringPrototypeToWellFormed, `${value}`, []);
}

// An array without a prototype: index writes run no inherited setter, and
// nothing reads Array.prototype.
interface IndexedList<Item> {
	[index: number]: Item;
	length: number;
}

function createList<Item>(): IndexedList<Item> {
	const list: Item[] = [];
	ObjectSetPrototypeOf(list, null);
	return list;
}

function toArray<Item>(list: IndexedList<Item>, start: number, step: number): Item[] {
	const result: Item[] = [];
	ObjectSetPrototypeOf(result, null);
	for (let index = start; index < list.length; index += step) {
		result[result.length] = list[index];
	}
	ObjectSetPrototypeOf(result, ArrayPrototype);
	return result;
}

function isObject(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

// JSG's messages.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/jsg/resource.h#L43-L45
const kIllegalInvocation =
	"Illegal invocation: function called with incorrect `this` reference. " +
	"See https://developers.cloudflare.com/workers/observability/errors/#illegal-invocation-errors for details.";

export function illegalInvocation(): TypeError {
	return new TypeError(kIllegalInvocation);
}

// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/jsg/util.c%2B%2B#L839-L848
export function methodArgumentError(
	method: string,
	type: string,
	parameter: number,
	expected: string,
): TypeError {
	return new TypeError(
		`Failed to execute '${method}' on '${type}': parameter ${parameter} is not of type '${expected}'.`,
	);
}

export function constructorArgumentError(type: string, parameter: number, expected: string): TypeError {
	return new TypeError(
		`Failed to construct '${type}': constructor parameter ${parameter} is not of type '${expected}'.`,
	);
}

function setFunctionShape(fn: unknown, name: string | undefined): void {
	if (typeof fn !== "function") return;
	ObjectDefineProperty(fn, "length", { value: 0 });
	if (name !== undefined) ObjectDefineProperty(fn, "name", { value: name });
}

/**
 * A JSG constructor around `impl`: calling it without `new` throws JSG's
 * TypeError, its `length` is 0 and its `prototype` is writable, and the listed
 * statics are enumerable. Construction runs `impl` with the caller's
 * `new.target`, so subclasses work.
 */
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/jsg/resource.c%2B%2B#L31-L39
export function jsgConstructor<Impl extends new (...args: never[]) => object>(
	impl: Impl,
	name: string,
	statics: readonly string[] = [],
): Impl {
	const constructor = function (this: unknown, ...args: unknown[]): object {
		if (new.target === undefined) {
			throw new TypeError(
				`Failed to construct '${name}': Please use the 'new' operator, this object constructor cannot be called as a function.`,
			);
		}
		return Reflect.construct(impl, args, new.target);
	};
	ObjectDefineProperty(constructor, "name", { value: name });
	constructor.prototype = impl.prototype;
	ObjectDefineProperty(impl.prototype, "constructor", { value: constructor });
	for (const key of statics) {
		const value: unknown = ReflectGet(impl, key);
		setFunctionShape(value, undefined);
		ObjectDefineProperty(constructor, key, {
			configurable: true,
			enumerable: true,
			value,
			writable: true,
		});
	}
	// SAFETY: constructor forwards every construction to impl with the caller's
	// new.target, and carries impl's prototype and the listed statics.
	return constructor as unknown as Impl;
}

// JSG marks each resource prototype with these symbols; Symbol.toStringTag is
// writable.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/jsg/resource.h#L1275-L1279
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/jsg/resource.h#L2089-L2105
const kResourceTypeInspect = Symbol("kResourceTypeInspect");
const kInternalClass = Symbol.for("cloudflare:internal-class");

/**
 * Gives a prototype JSG's shape: string-keyed methods and accessors are
 * enumerable, with length 0, and accessors are anonymous. Then adds JSG's
 * class marks.
 */
export function jsgPrototype(prototype: object, name: string): void {
	for (const key of Reflect.ownKeys(prototype)) {
		if (key === "constructor" || typeof key === "symbol") continue;
		const descriptor = Reflect.getOwnPropertyDescriptor(prototype, key);
		if (descriptor === undefined) continue;
		if (descriptor.get !== undefined || descriptor.set !== undefined) {
			setFunctionShape(descriptor.get, "");
			setFunctionShape(descriptor.set, "");
			ObjectDefineProperty(prototype, key, {
				configurable: true,
				enumerable: true,
				get: descriptor.get,
				set: descriptor.set,
			});
		} else if (typeof descriptor.value === "function") {
			setFunctionShape(descriptor.value, undefined);
			ObjectDefineProperty(prototype, key, {
				configurable: true,
				enumerable: true,
				value: descriptor.value,
				writable: true,
			});
		}
	}
	ObjectDefineProperty(prototype, Symbol.toStringTag, {
		configurable: true,
		value: name,
		writable: true,
	});
	ObjectDefineProperty(prototype, kInternalClass, { value: kInternalClass });
	ObjectDefineProperty(prototype, kResourceTypeInspect, { configurable: true, value: {} });
}

const inspectCustom = Symbol.for("nodejs.util.inspect.custom");

/** The util.inspect options a hook reads; it passes the rest on. */
export interface InspectHookOptions {
	breakLength?: number;
}

// Node.js inspect hooks are installed outside the class bodies so they stay out of the
// declared shapes that Workers code type-checks against.
export function defineInspect<Target extends object>(
	prototype: Target,
	hook: (this: Target, depth: number, options: InspectHookOptions) => string,
): void {
	ObjectDefineProperty(prototype, inspectCustom, {
		configurable: true,
		enumerable: false,
		value: hook,
		writable: true,
	});
}

// application/x-www-form-urlencoded parsing and serializing, over code units
// so that no patchable built-in runs.
// https://url.spec.whatwg.org/#concept-urlencoded

const utf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });

function hexValue(code: number): number {
	if (code >= 0x30 && code <= 0x39) return code - 0x30;
	if (code >= 0x41 && code <= 0x46) return code - 0x37;
	if (code >= 0x61 && code <= 0x66) return code - 0x57;
	return -1;
}

function decodeFormComponent(input: string, start: number, end: number): string {
	let index = start;
	while (index < end) {
		const code = codeUnitAt(input, index);
		if (code === 0x25 || code === 0x2b) break;
		index++;
	}
	if (index === end) return sliceString(input, start, end);
	const bytes = new Uint8Array((end - start) * 3);
	let length = 0;
	for (let position = start; position < end; position++) {
		const code = codeUnitAt(input, position);
		if (code === 0x2b) {
			bytes[length++] = 0x20;
		} else if (code === 0x25 && position + 2 < end) {
			const high = hexValue(codeUnitAt(input, position + 1));
			const low = hexValue(codeUnitAt(input, position + 2));
			if (high === -1 || low === -1) {
				bytes[length++] = code;
			} else {
				bytes[length++] = high * 16 + low;
				position += 2;
			}
		} else if (code < 0x80) {
			bytes[length++] = code;
		} else if (code < 0x800) {
			bytes[length++] = 0xc0 | (code >> 6);
			bytes[length++] = 0x80 | (code & 0x3f);
		} else if (code >= 0xd800 && code <= 0xdbff && position + 1 < end) {
			// The input is a USVString, so a high surrogate has its low one.
			const point = 0x10000 + ((code - 0xd800) << 10) + (codeUnitAt(input, ++position) - 0xdc00);
			bytes[length++] = 0xf0 | (point >> 18);
			bytes[length++] = 0x80 | ((point >> 12) & 0x3f);
			bytes[length++] = 0x80 | ((point >> 6) & 0x3f);
			bytes[length++] = 0x80 | (point & 0x3f);
		} else {
			bytes[length++] = 0xe0 | (code >> 12);
			bytes[length++] = 0x80 | ((code >> 6) & 0x3f);
			bytes[length++] = 0x80 | (code & 0x3f);
		}
	}
	return utf8Decoder.decode(new Uint8Array(bytes.buffer, 0, length));
}

function parseQuery(list: IndexedList<string>, input: string): void {
	list.length = 0;
	const end = input.length;
	let start = 0;
	while (start < end) {
		let position = start;
		let equals = -1;
		while (position < end) {
			const code = codeUnitAt(input, position);
			if (code === 0x26) break;
			if (code === 0x3d && equals === -1) equals = position;
			position++;
		}
		if (position > start) {
			const length = list.length;
			if (equals === -1) {
				list[length] = decodeFormComponent(input, start, position);
				list[length + 1] = "";
			} else {
				list[length] = decodeFormComponent(input, start, equals);
				list[length + 1] = decodeFormComponent(input, equals + 1, position);
			}
		}
		start = position + 1;
	}
}

const percentEncoded = createList<string>();
for (let byte = 0; byte < 256; byte++) {
	percentEncoded[byte] = `%${byte < 16 ? "0" : ""}${byte.toString(16).toUpperCase()}`;
}

function isFormUnreserved(code: number): boolean {
	return (
		(code >= 0x30 && code <= 0x39) ||
		(code >= 0x41 && code <= 0x5a) ||
		(code >= 0x61 && code <= 0x7a) ||
		code === 0x2a ||
		code === 0x2d ||
		code === 0x2e ||
		code === 0x5f
	);
}

function serializeFormComponent(value: string): string {
	let output = "";
	let copied = 0;
	const end = value.length;
	for (let index = 0; index < end; index++) {
		const code = codeUnitAt(value, index);
		if (isFormUnreserved(code)) continue;
		output += sliceString(value, copied, index);
		if (code === 0x20) {
			output += "+";
		} else if (code < 0x80) {
			output += percentEncoded[code];
		} else if (code < 0x800) {
			output += percentEncoded[0xc0 | (code >> 6)] + percentEncoded[0x80 | (code & 0x3f)];
		} else if (code >= 0xd800 && code <= 0xdbff && index + 1 < end) {
			const point = 0x10000 + ((code - 0xd800) << 10) + (codeUnitAt(value, ++index) - 0xdc00);
			output +=
				percentEncoded[0xf0 | (point >> 18)] +
				percentEncoded[0x80 | ((point >> 12) & 0x3f)] +
				percentEncoded[0x80 | ((point >> 6) & 0x3f)] +
				percentEncoded[0x80 | (point & 0x3f)];
		} else {
			output +=
				percentEncoded[0xe0 | (code >> 12)] +
				percentEncoded[0x80 | ((code >> 6) & 0x3f)] +
				percentEncoded[0x80 | (code & 0x3f)];
		}
		copied = index + 1;
	}
	return copied === 0 ? value : output + sliceString(value, copied, end);
}

function serializeQuery(list: IndexedList<string>): string {
	let output = "";
	for (let index = 0; index < list.length; index += 2) {
		if (index > 0) output += "&";
		output += `${serializeFormComponent(list[index])}=${serializeFormComponent(list[index + 1])}`;
	}
	return output;
}

// A stable merge sort of the pairs by name, in code units.
function sortQuery(list: IndexedList<string>): void {
	const count = list.length / 2;
	if (count < 2) return;
	let order = createList<number>();
	let scratch = createList<number>();
	for (let index = 0; index < count; index++) order[index] = index;
	for (let width = 1; width < count; width *= 2) {
		for (let low = 0; low < count; low += 2 * width) {
			const middle = Math.min(low + width, count);
			const high = Math.min(low + 2 * width, count);
			let left = low;
			let right = middle;
			for (let out = low; out < high; out++) {
				if (left < middle && (right >= high || !(list[order[right] * 2] < list[order[left] * 2]))) {
					scratch[out] = order[left++];
				} else {
					scratch[out] = order[right++];
				}
			}
		}
		const swap = order;
		order = scratch;
		scratch = swap;
	}
	const copy = createList<string>();
	for (let index = 0; index < list.length; index++) copy[index] = list[index];
	for (let index = 0; index < count; index++) {
		list[index * 2] = copy[order[index] * 2];
		list[index * 2 + 1] = copy[order[index] * 2 + 1];
	}
}

class SearchParamsState {
	list: IndexedList<string> = createList<string>();
	url: URLState | undefined = undefined;
}

// Node.js's own URL accessors. A Worker's URL is a Node.js URL whose
// prototype shadows them, so they are called on it directly.
type NodeURLAttribute =
	| "href"
	| "origin"
	| "protocol"
	| "username"
	| "password"
	| "host"
	| "hostname"
	| "port"
	| "pathname"
	| "search"
	| "hash";

const NodeURLPrototype: object = NodeURL.prototype;

function nodeAccessor(name: NodeURLAttribute): { get: Function; set: Function | undefined } {
	const descriptor = Reflect.getOwnPropertyDescriptor(NodeURLPrototype, name);
	if (typeof descriptor?.get !== "function") {
		// The agentOS VM's URL is a polyfill whose attributes may live elsewhere: use them as properties.
		return {
			get(this: object): unknown {
				return ReflectGet(this, name);
			},
			set(this: object, value: unknown): void {
				Reflect.set(this, name, value);
			},
		};
	}
	return { get: descriptor.get, set: descriptor.set };
}

const nodeAccessors: Record<NodeURLAttribute, { get: Function; set: Function | undefined }> = {
	href: nodeAccessor("href"),
	origin: nodeAccessor("origin"),
	protocol: nodeAccessor("protocol"),
	username: nodeAccessor("username"),
	password: nodeAccessor("password"),
	host: nodeAccessor("host"),
	hostname: nodeAccessor("hostname"),
	port: nodeAccessor("port"),
	pathname: nodeAccessor("pathname"),
	search: nodeAccessor("search"),
	hash: nodeAccessor("hash"),
};

function readNodeURL(url: object, name: NodeURLAttribute): string {
	return ReflectApply(nodeAccessors[name].get, url, []);
}

function writeNodeURL(url: object, name: NodeURLAttribute, value: string): void {
	const setter = nodeAccessors[name].set;
	if (setter !== undefined) ReflectApply(setter, url, [value]);
}

function isInvalidURLError(error: unknown): boolean {
	return isObject(error) && ReflectGet(error, "code") === "ERR_INVALID_URL";
}

class URLState {
	node: object;
	params: SearchParamsState | undefined = undefined;
	paramsObject: URLSearchParams | undefined = undefined;

	constructor(node: object) {
		this.node = node;
	}
}

function queryOf(node: object): string {
	const search = readNodeURL(node, "search");
	return search.length === 0 ? "" : sliceString(search, 1, search.length);
}

// A URL's searchParams follow its href and search setters.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/url-standard.c%2B%2B#L160-L165
function resetSearchParams(state: URLState): void {
	if (state.params !== undefined) parseQuery(state.params.list, queryOf(state.node));
}

// Every mutator, even one that changes nothing, reserializes the URL's query;
// an empty list removes it.
function updateURL(state: SearchParamsState): void {
	if (state.url !== undefined) writeNodeURL(state.url.node, "search", serializeQuery(state.list));
}

// workerd's URLSearchParams initializer: a sequence of pairs, a record, or a
// string. The whole sequence converts before any pair's length is checked.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/url-standard.c%2B%2B#L181-L209
function iterateSequence(iterable: object, method: Function, onValue: (value: unknown) => void): void {
	const iterator: unknown = ReflectApply(method, iterable, []);
	if (!isObject(iterator)) throw new TypeError("Result of the Symbol.iterator method is not an object");
	const next: unknown = ReflectGet(iterator, "next");
	if (typeof next !== "function") throw new TypeError("The iterator's next method is not a function");
	for (;;) {
		const result: unknown = ReflectApply(next, iterator, []);
		if (!isObject(result)) throw new TypeError("Iterator result is not an object");
		const done: unknown = ReflectGet(result, "done");
		const value: unknown = ReflectGet(result, "value");
		// JSG also takes the value of the result that ends the iteration, such
		// as a generator's return value.
		if (done) {
			if (value !== undefined) onValue(value);
			return;
		}
		onValue(value);
	}
}

function toStringSequence(value: unknown): IndexedList<string> {
	const method: unknown = isObject(value) ? ReflectGet(value, Symbol.iterator) : undefined;
	if (!isObject(value) || typeof method !== "function") {
		throw new TypeError("Invalid URL search params sequence.");
	}
	const items = createList<string>();
	iterateSequence(value, method, (item) => {
		items[items.length] = toUSVString(item);
	});
	return items;
}

function initializeFromObject(list: IndexedList<string>, init: object): void {
	const method: unknown = ReflectGet(init, Symbol.iterator);
	if (typeof method === "function") {
		const pairs = createList<IndexedList<string>>();
		iterateSequence(init, method, (item) => {
			pairs[pairs.length] = toStringSequence(item);
		});
		for (let index = 0; index < pairs.length; index++) {
			if (pairs[index].length !== 2) throw new TypeError("Invalid URL search params sequence.");
		}
		for (let index = 0; index < pairs.length; index++) {
			list[index * 2] = pairs[index][0];
			list[index * 2 + 1] = pairs[index][1];
		}
		return;
	}
	// A record: JSG reads every own enumerable string key's descriptor, then
	// each value. Keys that convert to the same string keep the first one's
	// position and the last one's value.
	const keys = Reflect.ownKeys(init);
	const enumerable = createList<string>();
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index];
		if (typeof key === "symbol") continue;
		if (Reflect.getOwnPropertyDescriptor(init, key)?.enumerable === true) {
			enumerable[enumerable.length] = key;
		}
	}
	const positions = new Map<string, number>();
	for (let index = 0; index < enumerable.length; index++) {
		const key = enumerable[index];
		const value = toUSVString(ReflectGet(init, key));
		const name = toUSVString(key);
		const position = positions.get(name);
		if (position === undefined) {
			const length = list.length;
			positions.set(name, length);
			list[length] = name;
			list[length + 1] = value;
		} else {
			list[position + 1] = value;
		}
	}
}

export type URLSearchParamsInit =
	| Iterable<Iterable<string>>
	| Record<string, string>
	| string;

let createLinkedSearchParams: (state: SearchParamsState) => URLSearchParamsImpl;
let searchParamsStateOf: (value: unknown) => SearchParamsState;
let isSearchParams: (value: unknown) => boolean;

// Exported so that declarations of the globals can name it.
export class URLSearchParamsImpl {
	#state: SearchParamsState;

	static {
		createLinkedSearchParams = (state) => {
			const params = new URLSearchParamsImpl();
			params.#state = state;
			return params;
		};
		searchParamsStateOf = (value) => {
			if (isObject(value) && #state in value) return value.#state;
			throw illegalInvocation();
		};
		isSearchParams = (value) => isObject(value) && #state in value;
	}

	constructor(init?: URLSearchParamsInit) {
		const state = new SearchParamsState();
		const value: unknown = init;
		if (isObject(value)) {
			initializeFromObject(state.list, value);
		} else if (value !== undefined) {
			const query = toUSVString(value);
			const start = query.length > 0 && codeUnitAt(query, 0) === 0x3f ? 1 : 0;
			parseQuery(state.list, sliceString(query, start, query.length));
		}
		this.#state = state;
	}

	get size(): number {
		return searchParamsStateOf(this).list.length / 2;
	}

	append(name: string, value: string): void {
		const state = searchParamsStateOf(this);
		if (arguments.length < 2) {
			throw methodArgumentError("append", "URLSearchParams", arguments.length + 1, "USVString");
		}
		const pairName = toUSVString(name);
		const pairValue = toUSVString(value);
		const list = state.list;
		const length = list.length;
		list[length] = pairName;
		list[length + 1] = pairValue;
		updateURL(state);
	}

	delete(name: string, value?: string): void {
		const state = searchParamsStateOf(this);
		if (arguments.length < 1) throw methodArgumentError("delete", "URLSearchParams", 1, "USVString");
		const pairName = toUSVString(name);
		const pairValue = value === undefined ? undefined : toUSVString(value);
		const list = state.list;
		let kept = 0;
		for (let index = 0; index < list.length; index += 2) {
			if (list[index] === pairName && (pairValue === undefined || list[index + 1] === pairValue)) continue;
			list[kept] = list[index];
			list[kept + 1] = list[index + 1];
			kept += 2;
		}
		list.length = kept;
		updateURL(state);
	}

	get(name: string): string | null {
		const state = searchParamsStateOf(this);
		if (arguments.length < 1) throw methodArgumentError("get", "URLSearchParams", 1, "USVString");
		const pairName = toUSVString(name);
		const list = state.list;
		for (let index = 0; index < list.length; index += 2) {
			if (list[index] === pairName) return list[index + 1];
		}
		return null;
	}

	getAll(name: string): string[] {
		const state = searchParamsStateOf(this);
		if (arguments.length < 1) throw methodArgumentError("getAll", "URLSearchParams", 1, "USVString");
		const pairName = toUSVString(name);
		const list = state.list;
		const values = createList<string>();
		for (let index = 0; index < list.length; index += 2) {
			if (list[index] === pairName) values[values.length] = list[index + 1];
		}
		return toArray(values, 0, 1);
	}

	has(name: string, value?: string): boolean {
		const state = searchParamsStateOf(this);
		if (arguments.length < 1) throw methodArgumentError("has", "URLSearchParams", 1, "USVString");
		const pairName = toUSVString(name);
		const pairValue = value === undefined ? undefined : toUSVString(value);
		const list = state.list;
		for (let index = 0; index < list.length; index += 2) {
			if (list[index] === pairName && (pairValue === undefined || list[index + 1] === pairValue)) {
				return true;
			}
		}
		return false;
	}

	set(name: string, value: string): void {
		const state = searchParamsStateOf(this);
		if (arguments.length < 2) {
			throw methodArgumentError("set", "URLSearchParams", arguments.length + 1, "USVString");
		}
		const pairName = toUSVString(name);
		const pairValue = toUSVString(value);
		const list = state.list;
		let found = false;
		let kept = 0;
		for (let index = 0; index < list.length; index += 2) {
			if (list[index] === pairName) {
				if (found) continue;
				found = true;
				list[kept] = pairName;
				list[kept + 1] = pairValue;
			} else {
				list[kept] = list[index];
				list[kept + 1] = list[index + 1];
			}
			kept += 2;
		}
		list.length = kept;
		if (!found) {
			list[kept] = pairName;
			list[kept + 1] = pairValue;
		}
		updateURL(state);
	}

	sort(): void {
		const state = searchParamsStateOf(this);
		sortQuery(state.list);
		updateURL(state);
	}

	entries(): IterableIterator<[key: string, value: string]> {
		return iterableIterator(new EntryIterator(searchParamsStateOf(this)));
	}

	keys(): IterableIterator<string> {
		return iterableIterator(new KeyIterator(searchParamsStateOf(this)));
	}

	values(): IterableIterator<string> {
		return iterableIterator(new ValueIterator(searchParamsStateOf(this)));
	}

	// JSG passes undefined as the receiver for a null or undefined thisArg.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/url-standard.c%2B%2B#L333-L342
	forEach<This = unknown>(
		callback: (
			this: This,
			value: string,
			key: string,
			parent: URLSearchParams,
		) => void,
		thisArg?: This,
	): void {
		const state = searchParamsStateOf(this);
		const fn: unknown = callback;
		if (typeof fn !== "function") {
			throw methodArgumentError("forEach", "URLSearchParams", 1, "function");
		}
		const receiver = thisArg === null ? undefined : thisArg;
		const list = state.list;
		for (let index = 0; index < list.length; index += 2) {
			ReflectApply(fn, receiver, [list[index + 1], list[index], this]);
		}
	}

	toString(): string {
		return serializeQuery(searchParamsStateOf(this).list);
	}

	// JSG's @@iterator is its own function, not `entries`.
	[Symbol.iterator](): IterableIterator<[key: string, value: string]> {
		return iterableIterator(new EntryIterator(searchParamsStateOf(this)));
	}
}

// workerd has one iterator class per kind, each brand-checked, live by
// index, and with JSG struct results.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/url-standard.h#L61-L75
function iteratorClass<Value>(name: string, select: (list: IndexedList<string>, index: number) => Value) {
	const Iterator = class {
		#params: SearchParamsState;
		#index = 0;

		constructor(params: SearchParamsState) {
			if (!(params instanceof SearchParamsState)) throw new TypeError("Illegal constructor");
			this.#params = params;
		}

		next(): IteratorResult<Value, undefined> {
			const self: unknown = this;
			if (!isObject(self) || !(#params in self)) throw illegalInvocation();
			const list = self.#params.list;
			const index = self.#index * 2;
			if (index >= list.length) return { done: true, value: undefined };
			self.#index++;
			return { done: false, value: select(list, index) };
		}
	};
	ObjectDefineProperty(Iterator, "name", { value: name });
	ObjectSetPrototypeOf(Iterator.prototype, IteratorPrototype);
	jsgPrototype(Iterator.prototype, name);
	return Iterator;
}

const EntryIterator = iteratorClass<[key: string, value: string]>("EntryIterator", (list, index) => [
	list[index],
	list[index + 1],
]);
const KeyIterator = iteratorClass("KeyIterator", (list, index) => list[index]);
const ValueIterator = iteratorClass("ValueIterator", (list, index) => list[index + 1]);

// The type name that workerd's serializer reports for a URL, URLSearchParams
// or search params iterator, which it cannot serialize; undefined for any
// other value. A subclass instance reports its own class.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/url/serialization.js#L5-L33
export function uncloneableUrlTypeName(value: unknown): string | undefined {
	if (!isObject(value)) return undefined;
	if (value instanceof EntryIterator) return "EntryIterator";
	if (value instanceof KeyIterator) return "KeyIterator";
	if (value instanceof ValueIterator) return "ValueIterator";
	if (!isURL(value) && !isSearchParams(value)) return undefined;
	const constructor: unknown = ReflectGet(value, "constructor");
	if (typeof constructor === "function" && constructor.name !== "") return constructor.name;
	return isURL(value) ? "URL" : "URLSearchParams";
}

function iterableIterator<Value>(iterator: { next(): IteratorResult<Value, undefined> }): IterableIterator<Value> {
	// SAFETY: each iterator prototype inherits %IteratorPrototype%, whose
	// @@iterator returns the iterator itself.
	return iterator as IterableIterator<Value>;
}

// Typed without Node's members, which URLImpl redefines.
interface NodeURLBaseConstructor {
	new (input: string, base?: string): object;
}

const NodeURLBase: NodeURLBaseConstructor = NodeURL;

// Parses with Node.js's URL, and reports a failure with workerd's message.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/url-standard.c%2B%2B#L35-L45
class ParsedURL extends NodeURLBase {
	constructor(input: string, base: string | undefined) {
		try {
			super(input, base);
		} catch (error) {
			if (isInvalidURLError(error)) throw new TypeError("Invalid URL string.");
			throw error;
		}
	}
}

let isURL: (value: unknown) => boolean;
let urlStateOf: (value: unknown) => URLState;

// Each instance is a Node.js URL, so Node.js built-ins accept it and
// structured clone refuses it. URL.prototype does not inherit Node's
// prototype. Exported so that declarations of the globals can name it.
export class URLImpl extends ParsedURL {
	#state: URLState;

	static {
		isURL = (value) => isObject(value) && #state in value;
		urlStateOf = (value) => {
			if (isObject(value) && #state in value) return value.#state;
			throw illegalInvocation();
		};
	}

	constructor(url: string | URL, base?: string | URL) {
		if (arguments.length === 0) throw constructorArgumentError("URL", 1, "USVString");
		const input = toUSVString(url);
		super(input, base === undefined ? undefined : toUSVString(base));
		this.#state = new URLState(this);
	}

	get origin(): string {
		return readNodeURL(urlStateOf(this).node, "origin");
	}

	get href(): string {
		return readNodeURL(urlStateOf(this).node, "href");
	}

	// Only the href setter throws.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/url-standard.c%2B%2B#L89-L98
	set href(value: string) {
		const state = urlStateOf(this);
		try {
			writeNodeURL(state.node, "href", toUSVString(value));
		} catch (error) {
			if (!isInvalidURLError(error)) throw error;
			throw new TypeError(
				"Failed to set the 'href' property on 'URL': the provided value is not of type 'valid URL string'.",
			);
		}
		resetSearchParams(state);
	}

	get protocol(): string {
		return readNodeURL(urlStateOf(this).node, "protocol");
	}

	set protocol(value: string) {
		writeNodeURL(urlStateOf(this).node, "protocol", toUSVString(value));
	}

	get username(): string {
		return readNodeURL(urlStateOf(this).node, "username");
	}

	set username(value: string) {
		writeNodeURL(urlStateOf(this).node, "username", toUSVString(value));
	}

	get password(): string {
		return readNodeURL(urlStateOf(this).node, "password");
	}

	set password(value: string) {
		writeNodeURL(urlStateOf(this).node, "password", toUSVString(value));
	}

	get host(): string {
		return readNodeURL(urlStateOf(this).node, "host");
	}

	set host(value: string) {
		writeNodeURL(urlStateOf(this).node, "host", toUSVString(value));
	}

	get hostname(): string {
		return readNodeURL(urlStateOf(this).node, "hostname");
	}

	set hostname(value: string) {
		writeNodeURL(urlStateOf(this).node, "hostname", toUSVString(value));
	}

	get port(): string {
		return readNodeURL(urlStateOf(this).node, "port");
	}

	set port(value: string) {
		writeNodeURL(urlStateOf(this).node, "port", toUSVString(value));
	}

	get pathname(): string {
		return readNodeURL(urlStateOf(this).node, "pathname");
	}

	set pathname(value: string) {
		writeNodeURL(urlStateOf(this).node, "pathname", toUSVString(value));
	}

	get search(): string {
		return readNodeURL(urlStateOf(this).node, "search");
	}

	set search(value: string) {
		const state = urlStateOf(this);
		writeNodeURL(state.node, "search", toUSVString(value));
		resetSearchParams(state);
	}

	get hash(): string {
		return readNodeURL(urlStateOf(this).node, "hash");
	}

	set hash(value: string) {
		writeNodeURL(urlStateOf(this).node, "hash", toUSVString(value));
	}

	// The same object for the URL's lifetime.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/url-standard.c%2B%2B#L74-L79
	get searchParams(): URLSearchParams {
		const state = urlStateOf(this);
		if (state.paramsObject === undefined) {
			const params = new SearchParamsState();
			params.url = state;
			parseQuery(params.list, queryOf(state.node));
			state.params = params;
			state.paramsObject = createLinkedSearchParams(params);
		}
		return state.paramsObject;
	}

	toJSON(): string {
		return readNodeURL(urlStateOf(this).node, "href");
	}

	toString(): string {
		return readNodeURL(urlStateOf(this).node, "href");
	}

	static canParse(url: string, base?: string): boolean {
		if (arguments.length === 0) throw methodArgumentError("canParse", "URL", 1, "USVString");
		const input = toUSVString(url);
		return base === undefined ? NodeURL.canParse(input) : NodeURL.canParse(input, toUSVString(base));
	}

	static parse(url: string, base?: string): URLImpl | null {
		if (arguments.length === 0) throw methodArgumentError("parse", "URL", 1, "USVString");
		const input = toUSVString(url);
		const node = base === undefined ? NodeURL.parse(input) : NodeURL.parse(input, toUSVString(base));
		return node === null ? null : new URLImpl(node.href);
	}

	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/url-standard.c%2B%2B#L63-L72
	static createObjectURL(object: File | Blob): string {
		const value: unknown = object;
		if (!(value instanceof Blob)) throw methodArgumentError("createObjectURL", "URL", 1, "File or Blob");
		throw new Error("URL.createObjectURL() is not implemented");
	}

	static revokeObjectURL(object_url: string): void {
		if (arguments.length === 0) throw methodArgumentError("revokeObjectURL", "URL", 1, "USVString");
		toUSVString(object_url);
		throw new Error("URL.revokeObjectURL() is not implemented");
	}
}

Object.setPrototypeOf(URLImpl.prototype, Object.prototype);

// The public types are structural, without the classes' private state, as in
// Cloudflare's declarations.
export type URL = Pick<URLImpl, keyof URLImpl>;
export type URLSearchParams = Pick<URLSearchParamsImpl, keyof URLSearchParamsImpl>;

export interface URLConstructor {
	new (url: string | URL, base?: string | URL): URL;
	readonly prototype: URL;
	canParse(url: string, base?: string): boolean;
	parse(url: string, base?: string): URL | null;
	createObjectURL(object: File | Blob): string;
	revokeObjectURL(object_url: string): void;
}

export interface URLSearchParamsConstructor {
	new (init?: URLSearchParamsInit): URLSearchParams;
	readonly prototype: URLSearchParams;
}

export const URL: URLConstructor = jsgConstructor(URLImpl, "URL", [
	"canParse",
	"parse",
	"createObjectURL",
	"revokeObjectURL",
]);
export const URLSearchParams: URLSearchParamsConstructor = jsgConstructor(
	URLSearchParamsImpl,
	"URLSearchParams",
);

jsgPrototype(URL.prototype, "URL");
jsgPrototype(URLSearchParams.prototype, "URLSearchParams");

function inspectWithoutHook(value: object, depth: number, options: InspectHookOptions): string {
	return inspect(value, { ...options, customInspect: false, depth });
}

// workerd shows the entry count, as for a Map.
defineInspect(URLSearchParams.prototype, function (depth, options) {
	let state: SearchParamsState;
	try {
		state = searchParamsStateOf(this);
	} catch {
		return inspectWithoutHook(this, depth, options);
	}
	const list = state.list;
	const count = list.length / 2;
	if (count === 0) return "URLSearchParams(0) {}";
	const entries = toArray(list, 0, 2).map(
		(name, index) => `${inspect(name, options)} => ${inspect(list[index * 2 + 1], options)}`,
	);
	const singleLine = `URLSearchParams(${count}) { ${entries.join(", ")} }`;
	const breakLength = options.breakLength ?? 80;
	return singleLine.length <= breakLength
		? singleLine
		: `URLSearchParams(${count}) {\n  ${entries.join(",\n  ")}\n}`;
});

// Gives util.inspect the class name "URL" for the display object.
const URLDisplay = class URL {};

// Workerd lists origin first, unlike Node.js, which starts with href.
defineInspect(URL.prototype, function (depth, options) {
	let state: URLState;
	try {
		state = urlStateOf(this);
	} catch {
		return inspectWithoutHook(this, depth, options);
	}
	const url = state.node;
	const display = Object.create(URLDisplay.prototype);
	Object.assign(display, {
		origin: readNodeURL(url, "origin"),
		href: readNodeURL(url, "href"),
		protocol: readNodeURL(url, "protocol"),
		username: readNodeURL(url, "username"),
		password: readNodeURL(url, "password"),
		host: readNodeURL(url, "host"),
		hostname: readNodeURL(url, "hostname"),
		port: readNodeURL(url, "port"),
		pathname: readNodeURL(url, "pathname"),
		search: readNodeURL(url, "search"),
		hash: readNodeURL(url, "hash"),
		searchParams: this.searchParams,
	});
	return inspect(display, { ...options, depth });
});

// node:url's format() and other Node.js built-ins check `instanceof URL`
// against Node's own class, so url.format() of a Worker's URL would drop its
// credentials. Node's URL also recognizes a Worker's URL, which has the same
// members.
const ordinaryHasInstance = Function.prototype[Symbol.hasInstance];
if (Object.isExtensible(NodeURL)) {
	ObjectDefineProperty(NodeURL, Symbol.hasInstance, {
		configurable: true,
		value: function (this: Function, value: unknown): boolean {
			if (this === NodeURL && isURL(value)) return true;
			return ReflectApply(ordinaryHasInstance, this, [value]);
		},
	});
}
