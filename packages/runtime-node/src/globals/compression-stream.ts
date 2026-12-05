// CompressionStream and DecompressionStream as workerd's C++ classes behave:
// TransformStream subclasses whose sides are internal byte streams over one
// codec. A write runs the codec as soon as it is issued and settles when the
// codec has consumed the chunk, with or without a reader; the output waits in
// the codec's buffer until a read takes it.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/compression.c%2B%2B#L22-L253
import type { Transform } from "node:stream";
import {
	constants as zlibConstants,
	createBrotliCompress,
	createBrotliDecompress,
	createDeflate,
	createDeflateRaw,
	createGzip,
	createInflate,
	createInflateRaw,
} from "node:zlib";

import { bufferSourceBytes } from "./buffer-source.js";
import { recreateThroughKj } from "./kj-exception.js";
import { ReadableStream, TransformStream, WritableStream } from "./native.js";

type Mode = "compress" | "decompress";
type Format = "brotli" | "deflate" | "deflate-raw" | "gzip";

const formats: readonly string[] = ["brotli", "deflate", "deflate-raw", "gzip"];

function isFormat(value: string): value is Format {
	return formats.includes(value);
}

const formatMessage =
	"The compression format must be either 'deflate', 'deflate-raw', 'gzip' or 'brotli'.";
const trailingMessage = "Trailing bytes after end of compressed data";
const incompleteMessage = "Called close() on a decompression stream with incomplete data";
const singlePendingReadMessage =
	"This ReadableStream only supports a single pending read request at a time.";
const closedMessage = "This WritableStream has been closed.";
const badChunkMessage =
	"This TransformStream is being used as a byte stream, but received an object of non-ArrayBuffer/ArrayBufferView type on its writable side.";

interface ZlibEngine extends Transform {
	readonly bytesWritten: number;
	flush(kind: number, callback: (error?: Error | null) => void): void;
}

function createEngine(mode: Mode, format: Format): ZlibEngine {
	if (mode === "compress") {
		if (format === "brotli") return createBrotliCompress();
		if (format === "deflate") return createDeflate();
		if (format === "deflate-raw") return createDeflateRaw();
		return createGzip();
	}
	if (format === "brotli") return createBrotliDecompress();
	if (format === "deflate") return createInflate();
	// node:zlib's Gunzip skips bytes after a member and decodes concatenated
	// members, where workerd's decoder stops at the first member's end, so
	// gzip framing is parsed here around a raw inflate.
	return createInflateRaw();
}

// Drives a node:zlib stream one call at a time and collects its output as the
// engine produces it, without Node's readable buffering in between.
class Engine {
	readonly #engine: ZlibEngine;
	#ended = false;
	#reject: ((error: unknown) => void) | undefined;
	#error: { value: unknown } | undefined;

	constructor(engine: ZlibEngine, onOutput: (chunk: Uint8Array) => void) {
		this.#engine = engine;
		// node:zlib hands each output piece to push() before it calls the write
		// callback, and pushes null where the compressed data ends.
		Object.defineProperty(engine, "push", {
			configurable: true,
			value: (chunk: unknown): boolean => {
				if (chunk === null) this.#ended = true;
				else if (chunk instanceof Uint8Array && chunk.byteLength > 0) onOutput(chunk);
				return true;
			},
			writable: true,
		});
		engine.on("error", (error: unknown) => {
			this.#error ??= { value: error };
			this.#reject?.(error);
		});
	}

	get ended(): boolean {
		return this.#ended;
	}

	get consumed(): number {
		return this.#engine.bytesWritten;
	}

	#run(start: (done: (error?: Error | null) => void) => void): Promise<void> {
		if (this.#error !== undefined) return Promise.reject(this.#error.value);
		return new Promise<void>((resolve, reject) => {
			this.#reject = reject;
			start((error) => {
				this.#reject = undefined;
				if (error === undefined || error === null) resolve();
				else reject(error);
			});
		});
	}

	write(bytes: Uint8Array): Promise<void> {
		return this.#run((done) => this.#engine.write(bytes, done));
	}

	// Flushes with the finish flag through write(), so the output is collected
	// before the callback, where end() would report the writable side finished
	// before its flush has produced anything.
	finish(flag: number): Promise<void> {
		return this.#run((done) => this.#engine.flush(flag, done));
	}

	dispose(): void {
		this.#reject = undefined;
		this.#engine.destroy();
	}
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
	let value = index;
	for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
	return value >>> 0;
});

function crc32(crc: number, bytes: Uint8Array): number {
	let value = ~crc >>> 0;
	for (const byte of bytes) value = (crcTable[(value ^ byte) & 0xff] ?? 0) ^ (value >>> 8);
	return ~value >>> 0;
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
	const joined = new Uint8Array(left.byteLength + right.byteLength);
	joined.set(left);
	joined.set(right, left.byteLength);
	return joined;
}

function decompressionFailed(): TypeError {
	return new TypeError("Decompression failed.");
}

// The length of a complete RFC 1952 member header at the start of `bytes`, or
// undefined while more bytes are needed.
function gzipHeaderLength(bytes: Uint8Array): number | undefined {
	const magic = [0x1f, 0x8b, 0x08];
	for (let index = 0; index < Math.min(bytes.byteLength, magic.length); index++) {
		if (bytes[index] !== magic[index]) throw decompressionFailed();
	}
	if (bytes.byteLength < 10) return undefined;
	const flags = bytes[3] ?? 0;
	if ((flags & 0xe0) !== 0) throw decompressionFailed();
	let length = 10;
	if ((flags & 0x04) !== 0) {
		if (bytes.byteLength < length + 2) return undefined;
		length += 2 + ((bytes[length] ?? 0) | ((bytes[length + 1] ?? 0) << 8));
		if (bytes.byteLength < length) return undefined;
	}
	for (const flag of [0x08, 0x10]) {
		if ((flags & flag) === 0) continue;
		const end = bytes.indexOf(0, length);
		if (end < 0) return undefined;
		length = end + 1;
	}
	if ((flags & 0x02) !== 0) length += 2;
	return bytes.byteLength < length ? undefined : length;
}

// Where a gzip member stands. The body is raw deflate data.
type GzipPhase = "header" | "body" | "trailer" | "done";

// The codec stage of one stream: the engine, its buffered output, and
// workerd's strict decompression checks. Orange's compatibility profile
// enables strict_compression_checks, and brotli always gets them.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/compression.c%2B%2B#L295-L339
class Codec {
	readonly #mode: Mode;
	readonly #gzip: boolean;
	readonly #engine: Engine;
	#output: Uint8Array[] = [];
	#available = 0;
	#fed = 0;
	#phase: GzipPhase = "header";
	#pending: Uint8Array = new Uint8Array(0);
	#crc = 0;
	#size = 0;

	readonly #finishFlag: number;

	constructor(mode: Mode, format: Format) {
		this.#mode = mode;
		this.#gzip = mode === "decompress" && format === "gzip";
		this.#finishFlag =
			format === "brotli" ? zlibConstants.BROTLI_OPERATION_FINISH : zlibConstants.Z_FINISH;
		this.#engine = new Engine(createEngine(mode, format), (chunk) => {
			this.#output.push(chunk);
			this.#available += chunk.byteLength;
			if (this.#gzip) {
				this.#crc = crc32(this.#crc, chunk);
				this.#size = (this.#size + chunk.byteLength) >>> 0;
			}
		});
	}

	get available(): number {
		return this.#available;
	}

	// Moves buffered output into `target` and returns how many bytes it took.
	take(target: Uint8Array): number {
		let filled = 0;
		while (filled < target.byteLength) {
			const chunk = this.#output[0];
			if (chunk === undefined) break;
			const count = Math.min(chunk.byteLength, target.byteLength - filled);
			target.set(chunk.subarray(0, count), filled);
			filled += count;
			if (count === chunk.byteLength) this.#output.shift();
			else this.#output[0] = chunk.subarray(count);
		}
		this.#available -= filled;
		return filled;
	}

	dispose(): void {
		this.#output = [];
		this.#available = 0;
		this.#engine.dispose();
	}

	async write(bytes: Uint8Array): Promise<void> {
		try {
			if (this.#gzip) await this.#writeGzip(bytes);
			else await this.#feed(bytes);
		} catch (error: unknown) {
			throw this.#failure(error, false);
		}
	}

	async finish(): Promise<void> {
		try {
			if (this.#gzip) {
				if (this.#phase !== "done") throw new TypeError(incompleteMessage);
			} else if (!this.#engine.ended) {
				await this.#engine.finish(this.#finishFlag);
			}
		} catch (error: unknown) {
			throw this.#failure(error, true);
		}
		// The output is buffered here now. Node.js never sees the engine end, as
		// its output bypasses push(), so the native handle is released here.
		this.#engine.dispose();
	}

	#failure(error: unknown, closing: boolean): TypeError {
		if (error instanceof TypeError) return error;
		if (this.#mode === "compress") return new TypeError("Compression failed.");
		// node:zlib reports input that ends inside the compressed data as Z_BUF_ERROR.
		if (closing && Reflect.get(Object(error), "code") === "Z_BUF_ERROR") {
			return new TypeError(incompleteMessage);
		}
		return decompressionFailed();
	}

	// Feeds the engine and rejects input left over after the compressed data ends.
	// For gzip, returns how many bytes at the end of `bytes` follow the deflate
	// data. It resolves with a number on purpose: resolving with an object runs
	// the thenable check, which a Worker can observe through Object.prototype.
	async #feed(bytes: Uint8Array): Promise<number> {
		if (this.#engine.ended) {
			if (this.#gzip) return bytes.byteLength;
			throw new TypeError(trailingMessage);
		}
		this.#fed += bytes.byteLength;
		await this.#engine.write(bytes);
		const leftover = this.#fed - this.#engine.consumed;
		if (this.#mode === "decompress" && this.#engine.ended && leftover > 0) {
			if (this.#gzip) return leftover;
			throw new TypeError(trailingMessage);
		}
		return 0;
	}

	async #writeGzip(bytes: Uint8Array): Promise<void> {
		let input = bytes;
		if (this.#phase === "header") {
			const header = concatBytes(this.#pending, input);
			const length = gzipHeaderLength(header);
			if (length === undefined) {
				this.#pending = header;
				return;
			}
			this.#pending = new Uint8Array(0);
			this.#phase = "body";
			input = header.subarray(length);
		}
		if (this.#phase === "body" && input.byteLength > 0) {
			const leftover = await this.#feed(input);
			input = input.subarray(input.byteLength - leftover);
			if (this.#engine.ended) this.#phase = "trailer";
		}
		if (this.#phase === "done" && input.byteLength > 0) throw new TypeError(trailingMessage);
		if (this.#phase !== "trailer" || input.byteLength === 0) return;
		const trailer = concatBytes(this.#pending, input);
		if (trailer.byteLength < 8) {
			this.#pending = trailer;
			return;
		}
		const view = new DataView(trailer.buffer, trailer.byteOffset, trailer.byteLength);
		if (view.getUint32(0, true) !== this.#crc || view.getUint32(4, true) !== this.#size) {
			throw decompressionFailed();
		}
		this.#pending = new Uint8Array(0);
		this.#phase = "done";
		if (trailer.byteLength > 8) throw new TypeError(trailingMessage);
	}
}

interface ByobRequest {
	readonly view: ArrayBufferView | null;
	respond(bytesWritten: number): void;
}

interface ByteController {
	readonly byobRequest: ByobRequest | null;
	close(): void;
	enqueue(chunk: ArrayBufferView): void;
	error(reason?: unknown): void;
}

type Status = "open" | "ended" | { readonly error: unknown };

interface CodecPair {
	readonly readable: ReadableStream<Uint8Array>;
	readonly writable: WritableStream<ArrayBuffer | ArrayBufferView>;
	aborted: boolean;
}

const encoder = new TextEncoder();
// Chunks that the writer already copied at write() time.
const snapshots = new WeakSet<Uint8Array>();

// workerd's internal writable copies each chunk when write() is called and
// accepts strings as UTF-8 bytes. Returns undefined for any other value.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/streams/compression/buffer-lifecycle.js#L5-L11
function chunkSnapshot(chunk: unknown): Uint8Array | undefined {
	if (typeof chunk === "string") return encoder.encode(chunk);
	const bytes = bufferSourceBytes(chunk);
	if (bytes === undefined) return undefined;
	const copy = bytes.slice();
	snapshots.add(copy);
	return copy;
}

// The default read size of workerd's internal readable.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/streams/compression/delivery-shape.js#L20-L26
const readSize = 4096;

function nullPrototype<Value extends object>(value: Value): Value {
	return Object.assign(Object.create(null), value);
}

const codecReadables = new WeakSet<object>();
const codecWritables = new WeakMap<object, CodecPair>();

function createCodecPair(mode: Mode, format: Format): CodecPair {
	const codec = new Codec(mode, format);
	let controller: ByteController | undefined;
	let demand = false;
	let status: Status = "open";
	let readableDone = false;

	// Answers a waiting read from the codec's buffered output.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/compression.c%2B%2B#L196-L253
	const serve = (): void => {
		if (!demand || controller === undefined || readableDone || typeof status === "object") return;
		const request = controller.byobRequest;
		const view = request?.view;
		if (codec.available > 0) {
			demand = false;
			if (request !== null && view !== null && view !== undefined) {
				request.respond(codec.take(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)));
			} else {
				const bytes = new Uint8Array(Math.min(codec.available, readSize));
				codec.take(bytes);
				controller.enqueue(bytes);
			}
			return;
		}
		if (status === "ended") {
			demand = false;
			readableDone = true;
			controller.close();
		}
	};

	const fail = (error: unknown, readableReason: unknown): void => {
		if (typeof status === "object") return;
		status = { error };
		codec.dispose();
		if (readableDone) return;
		readableDone = true;
		controller?.error(readableReason);
	};

	const readable = new ReadableStream(
		nullPrototype({
			type: "bytes",
			autoAllocateChunkSize: readSize,
			start(readableController: ByteController): void {
				controller = readableController;
			},
			pull(): void {
				demand = true;
				serve();
			},
			// Canceling the readable errors the codec but leaves the writable as it
			// is: its writer.closed stays pending, and the next write rejects.
			// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/compression.c%2B%2B#L339-L342
			cancel(reason: unknown): void {
				readableDone = true;
				if (typeof status === "object") return;
				status = { error: reason };
				codec.dispose();
			},
		}),
		nullPrototype({ highWaterMark: 0 }),
	);

	const pair: CodecPair = {
		aborted: false,
		readable,
		writable: new WritableStream<ArrayBuffer | ArrayBufferView>(
			nullPrototype({
				async write(chunk: unknown): Promise<void> {
					if (typeof status === "object") throw status.error;
					const bytes = chunk instanceof Uint8Array && snapshots.has(chunk) ? chunk : chunkSnapshot(chunk);
					if (bytes === undefined) throw new TypeError(badChunkMessage);
					if (bytes.byteLength === 0) return;
					try {
						await codec.write(bytes);
					} catch (error: unknown) {
						fail(error, error);
						throw error;
					}
					serve();
				},
				async close(): Promise<void> {
					if (typeof status === "object") return;
					try {
						await codec.finish();
					} catch (error: unknown) {
						fail(error, error);
						throw error;
					}
					if (typeof status === "object") return;
					status = "ended";
					serve();
				},
				abort(reason: unknown): void {
					pair.aborted = true;
					fail(reason, recreateThroughKj(reason));
				},
			}),
			// The writer's desiredSize stays at 1: a write never counts against it.
			// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/streams/compression/backpressure.js#L13-L31
			nullPrototype({ highWaterMark: 1, size: (): number => 0 }),
		),
	};
	codecReadables.add(readable);
	codecWritables.set(pair.writable, pair);
	return pair;
}

type State = Record<PropertyKey, unknown>;

function isObject(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

// Node.js keeps stream state behind its unexported `kState` symbol. The agentOS
// VM's streams have no such slot; there the classes keep their own accessors.
const kState: symbol | undefined = Object.getOwnPropertySymbols(
	Reflect.construct(TransformStream, []),
).find((symbol) => symbol.description === "kState");

function stateOf(value: unknown): State | undefined {
	if (kState === undefined || !isObject(value)) return undefined;
	const state: unknown = Reflect.get(value, kState);
	return isObject(state) ? Object(state) : undefined;
}

function queueLength(value: unknown): number {
	const length: unknown = isObject(value) ? Reflect.get(value, "length") : undefined;
	return typeof length === "number" ? length : 0;
}

function queueItems(value: unknown): unknown[] {
	if (Array.isArray(value)) return value;
	if (!isObject(value)) return [];
	const list: unknown = Reflect.get(value, "list");
	const head: unknown = Reflect.get(value, "head");
	const mask: unknown = Reflect.get(value, "capacityMask");
	if (!Array.isArray(list) || typeof head !== "number" || typeof mask !== "number") return [];
	return Array.from({ length: queueLength(value) }, (_, index) => list[(head + index) & mask]);
}

function prototypeOf(name: string): object {
	const constructor: unknown = Reflect.get(globalThis, name);
	const prototype: unknown = isObject(constructor) ? Reflect.get(constructor, "prototype") : undefined;
	if (!isObject(prototype)) throw new Error(`Node.js does not provide ${name}`);
	return prototype;
}

function patchMethod(
	prototype: object,
	name: string,
	wrap: (native: Function) => (this: unknown, ...args: unknown[]) => unknown,
): void {
	const native: unknown = Reflect.get(prototype, name);
	if (typeof native !== "function") throw new Error(`Node.js stream method ${name} is missing`);
	const replacement = wrap(native);
	Object.defineProperty(replacement, "name", { value: name });
	Object.defineProperty(replacement, "length", { value: native.length });
	const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
	Object.defineProperty(prototype, name, {
		configurable: true,
		enumerable: descriptor?.enumerable ?? true,
		value: replacement,
		writable: true,
	});
}

function codecStreamOfReader(reader: unknown): boolean {
	const stream = stateOf(reader)?.stream;
	return isObject(stream) && codecReadables.has(stream);
}

// workerd's internal readable holds one pending read, and a reader's cancel
// rejects that read with the reason instead of resolving it as done.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/internal.c%2B%2B#L672-L676
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/compression.c%2B%2B#L149-L162
function installInternalReaderRules(readerName: string, requestsKey: string): void {
	const prototype = prototypeOf(readerName);
	patchMethod(prototype, "read", (native) =>
		function read(this: unknown, ...args: unknown[]): unknown {
			if (codecStreamOfReader(this) && queueLength(stateOf(this)?.[requestsKey]) > 0) {
				return Promise.reject(new TypeError(singlePendingReadMessage));
			}
			return Reflect.apply(native, this, args);
		},
	);
	patchMethod(prototype, "cancel", (native) =>
		function cancel(this: unknown, ...args: unknown[]): unknown {
			if (codecStreamOfReader(this)) {
				const [reason] = args;
				for (const request of queueItems(stateOf(this)?.[requestsKey])) {
					const requestState = stateOf(request);
					const reject = requestState?.reject;
					if (requestState === undefined || typeof reject !== "function") continue;
					requestState.resolve = () => reject(reason);
				}
			}
			return Reflect.apply(native, this, args);
		},
	);
}

function closeRequested(streamState: State): boolean {
	return ["closeRequest", "inFlightCloseRequest"].some((key) => {
		const request = streamState[key];
		return isObject(request) && Reflect.get(request, "promise") instanceof Promise;
	});
}

// workerd's internal writable copies the chunk inside write() and rejects a
// non-byte chunk without erroring the stream. Writes after close() or abort()
// reject as writes to a closed stream.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/streams/compression/chunk-types.js#L116-L143
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/streams/compression/propagation.js#L78-L158
function installInternalWriterRules(): void {
	patchMethod(prototypeOf("WritableStreamDefaultWriter"), "write", (native) =>
		function write(this: unknown, ...args: unknown[]): unknown {
			const stream = stateOf(this)?.stream;
			const pair = isObject(stream) ? codecWritables.get(stream) : undefined;
			const streamState = stateOf(stream);
			if (pair === undefined || streamState === undefined) return Reflect.apply(native, this, args);
			if (pair.aborted || closeRequested(streamState)) {
				return Promise.reject(new TypeError(closedMessage));
			}
			if (streamState.state !== "writable") return Reflect.apply(native, this, args);
			const bytes = chunkSnapshot(args[0]);
			if (bytes === undefined) return Promise.reject(new TypeError(badChunkMessage));
			return Reflect.apply(native, this, [bytes]);
		},
	);
}

if (kState !== undefined) {
	installInternalReaderRules("ReadableStreamDefaultReader", "readRequests");
	installInternalReaderRules("ReadableStreamBYOBReader", "readIntoRequests");
	installInternalWriterRules();
}

const pairs = new WeakMap<object, CodecPair>();

function pairOf(stream: unknown): CodecPair {
	const pair = isObject(stream) ? pairs.get(stream) : undefined;
	if (pair === undefined) throw new TypeError("Illegal invocation");
	return pair;
}

export interface CodecStreamConstructor {
	readonly prototype: TransformStream<ArrayBuffer | ArrayBufferView, Uint8Array>;
	new (format: string): TransformStream<ArrayBuffer | ArrayBufferView, Uint8Array>;
}

// workerd's classes are JSG classes: the constructor takes no declared
// parameters, prints as native code, and inherits readable and writable from
// TransformStream.prototype.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/compression.c%2B%2B#L383-L419
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/compression.c%2B%2B#L263-L267
function codecStreamClass(name: string, mode: Mode): CodecStreamConstructor {
	function CodecStream(this: unknown, ...args: unknown[]): object {
		if (new.target === undefined) {
			throw new TypeError(
				`Failed to construct '${name}': Please use the 'new' operator, this DOM object constructor cannot be called as a function.`,
			);
		}
		const [value] = args;
		if (value === undefined) {
			throw new TypeError(
				`Failed to construct '${name}': constructor parameter 1 is not of type 'string'.`,
			);
		}
		const format = `${value}`;
		if (!isFormat(format)) throw new TypeError(formatMessage);
		const pair = createCodecPair(mode, format);
		const stream: object = Reflect.construct(TransformStream, [], new.target);
		const state = stateOf(stream);
		if (state !== undefined) {
			state.readable = pair.readable;
			state.writable = pair.writable;
		}
		pairs.set(stream, pair);
		return stream;
	}
	Object.defineProperty(CodecStream, "name", { value: name });
	Object.setPrototypeOf(CodecStream.prototype, TransformStream.prototype);
	Object.defineProperty(CodecStream.prototype, Symbol.toStringTag, {
		configurable: true,
		value: name,
	});
	if (kState === undefined) {
		for (const side of ["readable", "writable"] as const) {
			Object.defineProperty(CodecStream.prototype, side, {
				configurable: true,
				enumerable: true,
				get(this: unknown) {
					return pairOf(this)[side];
				},
			});
		}
	}
	// A function Proxy prints as native code, as JSG constructors do.
	const exported = new Proxy(CodecStream, {});
	Object.defineProperty(CodecStream.prototype, "constructor", {
		configurable: true,
		value: exported,
		writable: true,
	});
	// SAFETY: CodecStream is a constructor function whose instances are
	// TransformStreams, built with new.target's prototype above.
	return exported as unknown as CodecStreamConstructor;
}

// SAFETY: the class implements the declared CompressionStream: a TransformStream from bytes to bytes.
const CompressionStreamValue = codecStreamClass("CompressionStream", "compress") as unknown as typeof CompressionStream;
// SAFETY: the class implements the declared DecompressionStream: a TransformStream from bytes to bytes.
const DecompressionStreamValue = codecStreamClass("DecompressionStream", "decompress") as unknown as typeof DecompressionStream;

// The exports are aliases, so `typeof CompressionStream` above names the declared
// Cloudflare global, not a constant of this module.
export { CompressionStreamValue as CompressionStream, DecompressionStreamValue as DecompressionStream };
