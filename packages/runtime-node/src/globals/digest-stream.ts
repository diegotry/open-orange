// crypto.DigestStream, as workerd's C++ implementation behaves.
// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/workerd/api/crypto/crypto.c%2B%2B#L1399-L1817
// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/tests/streams/digest/AGENTS.md
import { createHash, type Hash } from "node:crypto";

import { WritableStream } from "./native.js";

export interface DigestStreamOptions {
	toWellFormed?: boolean;
}

export interface SubtleCryptoHashAlgorithm {
	name: string;
}

interface DigestContext {
	write(bytes: Uint8Array): void;
	close(): ArrayBuffer;
}

class HashContext implements DigestContext {
	readonly #hash: Hash;
	constructor(algorithm: string) {
		this.#hash = createHash(algorithm);
	}
	write(bytes: Uint8Array): void {
		this.#hash.update(bytes);
	}
	close(): ArrayBuffer {
		return Uint8Array.from(this.#hash.digest()).buffer;
	}
}

// A reflected 32-bit CRC. Computed in JavaScript because a dynamic Worker's node:zlib in
// agentOS has no crc32().
function crc32Table(polynomial: number): Uint32Array {
	return Uint32Array.from({ length: 256 }, (_, index) => {
		let value = index;
		for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ polynomial : value >>> 1;
		return value >>> 0;
	});
}

class Crc32Context implements DigestContext {
	readonly #table: Uint32Array;
	#value = 0xffffffff;
	constructor(table: Uint32Array) {
		this.#table = table;
	}
	write(bytes: Uint8Array): void {
		let value = this.#value;
		for (const byte of bytes) value = (this.#table[(value ^ byte) & 0xff] ?? 0) ^ (value >>> 8);
		this.#value = value >>> 0;
	}
	close(): ArrayBuffer {
		const out = new DataView(new ArrayBuffer(4));
		out.setUint32(0, ~this.#value >>> 0);
		return out.buffer;
	}
}

// CRC-32 (ISO-HDLC), reflected polynomial 0xEDB88320, and CRC-32C (Castagnoli), 0x82F63B78.
const crc32IsoTable = crc32Table(0xedb88320);
const crc32cTable = crc32Table(0x82f63b78);

// CRC-64/NVME, reflected polynomial 0x9A6C9329AC4BC9B5, as two 32-bit halves.
const crc64High = new Uint32Array(256);
const crc64Low = new Uint32Array(256);
for (let index = 0; index < 256; index++) {
	let high = 0;
	let low = index;
	for (let bit = 0; bit < 8; bit++) {
		const carry = low & 1;
		low = ((low >>> 1) | ((high & 1) << 31)) >>> 0;
		high >>>= 1;
		if (carry) {
			high = (high ^ 0x9a6c9329) >>> 0;
			low = (low ^ 0xac4bc9b5) >>> 0;
		}
	}
	crc64High[index] = high;
	crc64Low[index] = low;
}

class Crc64NvmeContext implements DigestContext {
	#high = 0xffffffff;
	#low = 0xffffffff;
	write(bytes: Uint8Array): void {
		let high = this.#high;
		let low = this.#low;
		for (const byte of bytes) {
			const index = (low ^ byte) & 0xff;
			low = (((low >>> 8) | (high << 24)) ^ (crc64Low[index] ?? 0)) >>> 0;
			high = ((high >>> 8) ^ (crc64High[index] ?? 0)) >>> 0;
		}
		this.#high = high;
		this.#low = low;
	}
	close(): ArrayBuffer {
		const out = new DataView(new ArrayBuffer(8));
		out.setUint32(0, ~this.#high >>> 0);
		out.setUint32(4, ~this.#low >>> 0);
		return out.buffer;
	}
}

// Names match case-insensitively over the whole name.
// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/workerd/api/crypto/impl.c%2B%2B#L205-L221
const digestContexts: Readonly<Record<string, () => DigestContext>> = {
	crc32: () => new Crc32Context(crc32IsoTable),
	crc32c: () => new Crc32Context(crc32cTable),
	crc64nvme: () => new Crc64NvmeContext(),
	md5: () => new HashContext("md5"),
	"sha-1": () => new HashContext("sha1"),
	"sha-256": () => new HashContext("sha256"),
	"sha-384": () => new HashContext("sha384"),
	"sha-512": () => new HashContext("sha512"),
};

function newDigestContext(name: string): DigestContext {
	const create = Object.hasOwn(digestContexts, name.toLowerCase())
		? digestContexts[name.toLowerCase()]
		: undefined;
	if (create === undefined) {
		throw new DOMException("Unrecognized or unimplemented digest algorithm requested.", "NotSupportedError");
	}
	return create();
}

const replacement = new Uint8Array([0xef, 0xbf, 0xbd]);
const utf8 = new TextEncoder();

function isLeadSurrogate(unit: number): boolean {
	return (unit & 0xfc00) === 0xd800;
}

// By default a lone surrogate is hashed as WTF-8 (ED A0 80 for U+D800), not as U+FFFD.
function wtf8(text: string): Uint8Array {
	if (text.isWellFormed()) return utf8.encode(text);
	const bytes: number[] = [];
	for (let index = 0; index < text.length; index++) {
		const point = text.codePointAt(index) ?? 0;
		if (point > 0xffff) {
			bytes.push(...utf8.encode(String.fromCodePoint(point)));
			index++;
		} else if (point >= 0xd800 && point <= 0xdfff) {
			bytes.push(0xe0 | (point >> 12), 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f));
		} else {
			bytes.push(...utf8.encode(String.fromCharCode(point)));
		}
	}
	return Uint8Array.from(bytes);
}

// With toWellFormed, a lead surrogate at the end of a chunk waits for the next chunk, so a pair
// split across chunks is one code point, and a lead left at close is U+FFFD.
class StringEncoder {
	readonly #wellFormed: boolean;
	#pendingLead: string | undefined;
	constructor(wellFormed: boolean) {
		this.#wellFormed = wellFormed;
	}
	encode(text: string): Uint8Array {
		if (!this.#wellFormed) return wtf8(text);
		let units = (this.#pendingLead ?? "") + text;
		this.#pendingLead = undefined;
		if (units.length > 0 && isLeadSurrogate(units.charCodeAt(units.length - 1))) {
			this.#pendingLead = units.slice(-1);
			units = units.slice(0, -1);
		}
		return utf8.encode(units);
	}
	flush(): Uint8Array | undefined {
		if (this.#pendingLead === undefined) return undefined;
		this.#pendingLead = undefined;
		return replacement;
	}
}

const typedArrayPrototype = Reflect.getPrototypeOf(Uint8Array.prototype);
if (typedArrayPrototype === null) throw new Error("%TypedArray%.prototype is missing");
function intrinsicGetter(prototype: object, name: string): (this: unknown) => unknown {
	const getter = Object.getOwnPropertyDescriptor(prototype, name)?.get;
	if (getter === undefined) throw new Error(`${name} has no getter`);
	return getter;
}
const arrayBufferByteLength = intrinsicGetter(ArrayBuffer.prototype, "byteLength");
const typedArrayBuffer = intrinsicGetter(typedArrayPrototype, "buffer");
const typedArrayByteOffset = intrinsicGetter(typedArrayPrototype, "byteOffset");
const typedArrayByteLength = intrinsicGetter(typedArrayPrototype, "byteLength");
const dataViewBuffer = intrinsicGetter(DataView.prototype, "buffer");
const dataViewByteOffset = intrinsicGetter(DataView.prototype, "byteOffset");
const dataViewByteLength = intrinsicGetter(DataView.prototype, "byteLength");

function isArrayBuffer(value: object): value is ArrayBuffer {
	try {
		Reflect.apply(arrayBufferByteLength, value, []);
		return true;
	} catch {
		return false;
	}
}

// The bytes of a chunk, read from the view's internal slots, never its own (possibly
// overridden) properties. A detached or out-of-bounds view has no bytes.
function chunkBytes(chunk: object): Uint8Array {
	if (isArrayBuffer(chunk)) return new Uint8Array(chunk);
	const [bufferOf, offsetOf, lengthOf] =
		chunk instanceof DataView
			? [dataViewBuffer, dataViewByteOffset, dataViewByteLength]
			: [typedArrayBuffer, typedArrayByteOffset, typedArrayByteLength];
	try {
		const length = Reflect.apply(lengthOf, chunk, []);
		if (typeof length !== "number" || length === 0) return new Uint8Array();
		const buffer = Reflect.apply(bufferOf, chunk, []);
		const offset = Reflect.apply(offsetOf, chunk, []);
		// SAFETY: the intrinsic getters return an ArrayBuffer or SharedArrayBuffer and a number.
		return new Uint8Array(buffer as ArrayBufferLike, offset as number, length);
	} catch {
		return new Uint8Array();
	}
}

const badChunkMessage =
	"DigestStream is a byte stream but received an object of non-ArrayBuffer/ArrayBufferView/string type on its writable side.";

interface DigestState {
	bytesWritten: bigint;
	context: DigestContext;
	digest: Promise<ArrayBuffer>;
	encoder: StringEncoder;
	reject(reason: unknown): void;
	resolve(value: ArrayBuffer): void;
	status: "ready" | "closed" | { error: unknown };
}

const states = new WeakMap<object, DigestState>();

function stateOf(value: unknown): DigestState {
	const state = typeof value === "object" && value !== null ? states.get(value) : undefined;
	if (state === undefined) throw new TypeError("Illegal invocation");
	return state;
}

function readOptions(options: unknown): { toWellFormed: boolean } {
	if (options === undefined || options === null) return { toWellFormed: false };
	if (typeof options !== "object" && typeof options !== "function") {
		throw new TypeError("Failed to construct 'DigestStream': constructor parameter 2 is not of type 'Options'.");
	}
	return { toWellFormed: Boolean(Reflect.get(options, "toWellFormed")) };
}

function writeBytes(state: DigestState, bytes: Uint8Array): Promise<void> {
	if (bytes.byteLength === 0) return Promise.resolve();
	if (typeof state.status === "object") return Promise.reject(state.status.error);
	state.context.write(bytes);
	state.bytesWritten += BigInt(bytes.byteLength);
	return Promise.resolve();
}

// workerd's C++ DigestStream links its prototype to WritableStream.prototype, but not the
// constructor itself to WritableStream, so it is built with Reflect.construct rather than
// `class extends`. Subclasses still work, through new.target.
export interface DigestStream extends WritableStream<ArrayBuffer | ArrayBufferView | string> {
	readonly digest: Promise<ArrayBuffer>;
	readonly bytesWritten: bigint;
	[Symbol.dispose](): void;
}

export interface DigestStreamConstructor {
	new (algorithm: string | SubtleCryptoHashAlgorithm, options?: DigestStreamOptions): DigestStream;
	readonly prototype: DigestStream;
}

function DigestStreamFunction(
	this: unknown,
	algorithm: string | SubtleCryptoHashAlgorithm,
	options?: DigestStreamOptions,
): DigestStream {
	if (new.target === undefined) {
		throw new TypeError("Failed to construct 'DigestStream': Please use the 'new' operator.");
	}
	// workerd converts both arguments before it looks the algorithm up.
	const name =
		(typeof algorithm === "object" && algorithm !== null) || typeof algorithm === "function"
			? `${Reflect.get(algorithm, "name")}`
			: `${algorithm}`;
	const { toWellFormed } = readOptions(options);
	const context = newDigestContext(name);
	const completion = Promise.withResolvers<ArrayBuffer>();
	const state: DigestState = {
		bytesWritten: 0n,
		context,
		digest: completion.promise,
		encoder: new StringEncoder(toWellFormed),
		reject: completion.reject,
		resolve: completion.resolve,
		status: "ready",
	};
	const stream: object = Reflect.construct(
		WritableStream,
		[
			{
				write(chunk: unknown): Promise<void> {
					if (typeof chunk === "string") return writeBytes(state, state.encoder.encode(chunk));
					if (typeof chunk === "object" && chunk !== null && (isArrayBuffer(chunk) || ArrayBuffer.isView(chunk))) {
						return writeBytes(state, chunkBytes(chunk));
					}
					return Promise.reject(new TypeError(badChunkMessage));
				},
				close(): Promise<void> {
					if (typeof state.status === "object") return Promise.reject(state.status.error);
					if (state.status === "ready") {
						const owed = state.encoder.flush();
						if (owed !== undefined) {
							state.context.write(owed);
							state.bytesWritten += BigInt(owed.byteLength);
						}
						state.status = "closed";
						state.resolve(state.context.close());
					}
					return Promise.resolve();
				},
				abort(reason: unknown): void {
					if (state.status !== "ready") return;
					state.status = { error: reason };
					state.reject(reason);
				},
			},
		],
		new.target,
	);
	states.set(stream, state);
	// SAFETY: Reflect.construct built the WritableStream with new.target's prototype, which
	// inherits from DigestStream.prototype.
	return stream as DigestStream;
}

Object.setPrototypeOf(DigestStreamFunction.prototype, WritableStream.prototype);
Object.defineProperty(DigestStreamFunction, "name", { value: "DigestStream" });
Object.defineProperties(DigestStreamFunction.prototype, {
	digest: {
		configurable: true,
		enumerable: true,
		get(this: unknown) {
			return stateOf(this).digest;
		},
	},
	bytesWritten: {
		configurable: true,
		enumerable: true,
		get(this: unknown) {
			return stateOf(this).bytesWritten;
		},
	},
	[Symbol.dispose]: {
		configurable: true,
		writable: true,
		// Errors the digest and later non-empty writes, and leaves the stream itself alone.
		value(this: unknown) {
			const state = stateOf(this);
			if (state.status !== "ready") return;
			const reason = new TypeError("The DigestStream was disposed.");
			state.status = { error: reason };
			state.reject(reason);
		},
	},
	[Symbol.toStringTag]: { configurable: true, value: "DigestStream" },
});

// SAFETY: DigestStreamFunction is a constructor function whose prototype is set up above.
export const DigestStream = DigestStreamFunction as unknown as DigestStreamConstructor;
