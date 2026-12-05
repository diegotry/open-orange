import { isArrayBuffer, isSharedArrayBuffer, slotByteLength, slotBytes } from "./buffer-slots.js";
import { TransformStream, WritableStream } from "./native.js";
import { toInt, toUint64 } from "./stream-arguments.js";
import {
	byobReadError,
	isCloseQueued,
	keepLockedAfterPipe,
	markInternalReadable,
	markInternalWritable,
	pipeIntoState,
	replaceTransformSides,
} from "./stream-compat.js";
import { recordExpectedLength } from "./web-compat.js";
import { markWorkerdClass } from "./workerd-class.js";

export interface IdentityTransformStreamQueuingStrategy {
	highWaterMark?: number | bigint;
}

interface PendingWrite {
	bytes: Uint8Array;
	reject(reason: unknown): void;
	resolve(): void;
}

interface IdentityState {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<ArrayBuffer | ArrayBufferView>;
}

function isReadableStreamConstructor(value: unknown): value is typeof ReadableStream {
	return typeof value === "function" && typeof Reflect.get(value, "prototype") === "object";
}

// Node.js's own constructor, without the 4096-byte autoAllocateChunkSize that
// Orange gives byte sources, so a default read takes a whole write.
const maybeNodeReadableStream: unknown = Reflect.get(globalThis, "ReadableStream");
if (!isReadableStreamConstructor(maybeNodeReadableStream)) {
	throw new Error("Node.js does not provide the required ReadableStream global");
}
const NodeReadableStream = maybeNodeReadableStream;

const encoder = new TextEncoder();

// Null-prototype dictionaries, so members added to Object.prototype do not
// reach Node.js.
function nullPrototype<Members extends object>(members: Members): Members {
	const dictionary: Members = Object.assign(Object.create(null), members);
	return dictionary;
}

// workerd writes a string up to its first NUL character.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/internal.c%2B%2B#L1329-L1357
function stringBytes(chunk: string): Uint8Array {
	const nul = chunk.indexOf("\0");
	return encoder.encode(nul === -1 ? chunk : chunk.slice(0, nul));
}

const notBytesMessage =
	"This TransformStream is being used as a byte stream, but received an object of non-ArrayBuffer/ArrayBufferView type on its writable side.";

// workerd copies each written chunk inside write(), reading the buffer's
// extent from its internal slots, and accepts strings as UTF-8 bytes. An
// empty, detached or out-of-bounds chunk, and undefined, write nothing.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/internal.c%2B%2B#L1329-L1357
function copyChunk(chunk: unknown): Uint8Array | undefined {
	if (chunk === undefined) return undefined;
	let bytes: Uint8Array;
	if (typeof chunk === "string") {
		bytes = stringBytes(chunk);
	} else if (isArrayBuffer(chunk) || isSharedArrayBuffer(chunk) || ArrayBuffer.isView(chunk)) {
		bytes = slotBytes(chunk).slice();
	} else {
		throw new TypeError(notBytesMessage);
	}
	return bytes.byteLength === 0 ? undefined : bytes;
}

const copies = new WeakSet<Uint8Array>();

function ownCopy(chunk: unknown): Uint8Array | undefined {
	const bytes = copyChunk(chunk);
	if (bytes !== undefined) copies.add(bytes);
	return bytes;
}

// A chunk that reaches the sink without going through a writer, as a pipe's
// does, is sized and copied there.
function chunkSize(chunk: unknown): number {
	if (chunk instanceof Uint8Array && copies.has(chunk)) return chunk.byteLength;
	if (typeof chunk === "string") return stringBytes(chunk).byteLength;
	if (isArrayBuffer(chunk) || isSharedArrayBuffer(chunk) || ArrayBuffer.isView(chunk)) {
		return slotByteLength(chunk);
	}
	return 0;
}

const standardErrors: Record<string, ErrorConstructor> = {
	Error,
	EvalError,
	RangeError,
	ReferenceError,
	SyntaxError,
	TypeError,
	URIError,
};

// A reason that crosses into workerd's internal stream becomes a new error
// with the same type and message; undefined becomes "Stream was cancelled."
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/internal.c%2B%2B#L310-L321
function internalReason(reason: unknown): Error {
	if (reason === undefined) return new Error("Stream was cancelled.");
	if (!(reason instanceof Error)) return new Error(String(reason));
	const Constructor = Object.hasOwn(standardErrors, reason.name) ? standardErrors[reason.name] : Error;
	const error = new (Constructor ?? Error)(reason.message);
	if (error.name !== reason.name) error.name = reason.name;
	return error;
}

type ByteController = ReadableByteStreamController;

interface ByobRequest {
	readonly view: ArrayBufferView | null;
	respond(bytesWritten: number): void;
}

function isByobRequest(value: unknown): value is ByobRequest {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "respond") === "function";
}

// The Node.js types declare byobRequest as always undefined.
function byobRequestOf(controller: ByteController): ByobRequest | undefined {
	const request: unknown = Reflect.get(controller, "byobRequest");
	return isByobRequest(request) ? request : undefined;
}

interface PipeOptions {
	/** The writer's high-water mark in bytes, or undefined for workerd's inert default. */
	readonly highWaterMark: number | undefined;
	readonly expectedLength: bigint | undefined;
}

// Builds workerd's identity pipe: a byte-stream readable whose writes resolve
// only after a reader consumes them, so the pair holds no internal buffer.
// The readable side learns of a close, an abort or a length error on its
// next read, as workerd's does.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/identity-transform-stream.c%2B%2B#L56-L160
function createIdentityPipe(options: PipeOptions): IdentityState {
	let pending: PendingWrite | undefined;
	let pullWaiter: (() => void) | undefined;
	let readableController: ByteController | undefined;
	let writableController: WritableStreamDefaultController | undefined;
	let remaining = options.expectedLength;
	let delivered = 0n;
	let ending: { readonly error: unknown } | "close" | undefined;
	let writesClosed = false;
	let aborted = false;

	const wake = (): void => {
		const waiter = pullWaiter;
		pullWaiter = undefined;
		if (waiter === undefined || readableController === undefined) return;
		settleRead(readableController);
		waiter();
	};

	// Ends the readable side now if a read waits, or on the next read.
	const end = (how: { readonly error: unknown } | "close"): void => {
		if (ending !== undefined) return;
		ending = how;
		if (pullWaiter !== undefined) wake();
	};

	const deliver = (controller: ByteController, write: PendingWrite): void => {
		const request = byobRequestOf(controller);
		const view = request?.view;
		const bytes = write.bytes;
		let count: number;
		if (request !== undefined && view !== null && view !== undefined) {
			count = Math.min(view.byteLength, bytes.byteLength);
			write.bytes = bytes.subarray(count);
			new Uint8Array(view.buffer, view.byteOffset, count).set(bytes.subarray(0, count));
			delivered += BigInt(count);
			request.respond(count);
		} else {
			// Enqueueing transfers the copy's buffer, so take what is left first.
			count = bytes.byteLength;
			write.bytes = new Uint8Array(0);
			delivered += BigInt(count);
			controller.enqueue(bytes);
		}
		// A partly read FixedLengthStream reports what it has left.
		if (options.expectedLength !== undefined) {
			recordExpectedLength(readable, options.expectedLength - delivered);
		}
		if (write.bytes.byteLength === 0) {
			pending = undefined;
			write.resolve();
		}
	};

	const settleRead = (controller: ByteController): void => {
		const write = pending;
		if (write !== undefined) {
			deliver(controller, write);
			return;
		}
		if (ending === "close") {
			controller.close();
			byobRequestOf(controller)?.respond(0);
		} else if (ending !== undefined) {
			controller.error(ending.error);
		}
	};

	const readable = new NodeReadableStream(nullPrototype({
		type: "bytes",
		start(controller: ByteController) {
			readableController = controller;
		},
		pull(controller: ByteController): Promise<void> | undefined {
			if (pending !== undefined || ending !== undefined) {
				settleRead(controller);
				return undefined;
			}
			return new Promise<void>((resolve) => {
				pullWaiter = resolve;
			});
		},
		cancel(reason: unknown) {
			const error = internalReason(reason);
			writesClosed = isCloseQueued(writable);
			pending?.reject(error);
			pending = undefined;
			writableController?.error(error);
		},
	}), nullPrototype({ highWaterMark: 0 }));

	// workerd counts a writer's high-water mark in bytes when one is given,
	// and otherwise keeps desiredSize at 1.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/internal.c%2B%2B#L1805-L1817
	const strategy = nullPrototype(
		options.highWaterMark === undefined
			? { highWaterMark: 1, size: (): number => 0 }
			: { highWaterMark: options.highWaterMark, size: chunkSize },
	);

	const writable = new WritableStream<ArrayBuffer | ArrayBufferView>(nullPrototype({
		start(controller: WritableStreamDefaultController) {
			writableController = controller;
		},
		write(chunk: unknown, controller: WritableStreamDefaultController): Promise<void> | undefined {
			const pipe = pipeIntoState(writable);
			// Workerd's pipe loop stops writing once its signal aborts, so a chunk
			// read after the abort never reaches the identity pipe.
			// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/streams/internal.c%2B%2B#L2531-L2535
			if (pipe?.signal?.aborted === true) return undefined;
			let bytes: Uint8Array | undefined;
			try {
				bytes = chunk instanceof Uint8Array && copies.has(chunk) ? chunk : copyChunk(chunk);
			} catch (error: unknown) {
				if (pipe === undefined) throw error;
				// A pipe into an internal writable aborts it on a non-byte chunk.
				// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/streams/internal.c%2B%2B#L2496-L2501
				const noBytes = new TypeError("This WritableStream only supports writing byte types.");
				end({ error: noBytes });
				throw noBytes;
			}
			if (bytes === undefined || ending !== undefined) return undefined;
			if (remaining !== undefined) {
				// A FixedLengthStream reports too many bytes to the reader, and the
				// write itself succeeds.
				// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/identity-transform-stream.c%2B%2B#L119-L135
				if (BigInt(bytes.byteLength) > remaining) {
					end({ error: new TypeError("Attempt to write too many bytes through a FixedLengthStream.") });
					return undefined;
				}
				remaining -= BigInt(bytes.byteLength);
			}
			const { promise, reject, resolve } = Promise.withResolvers<void>();
			const write = { bytes, reject, resolve };
			pending = write;
			// Aborting the writable rejects a write that no reader has taken yet
			// without waiting for one, and the reader then sees the lost data.
			// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/internal.c%2B%2B#L1300-L1303
			const signal: unknown = Reflect.get(controller, "signal");
			if (signal instanceof AbortSignal) {
				signal.addEventListener(
					"abort",
					() => {
						if (pending !== write) return;
						pending = undefined;
						end({ error: new Error("Network connection lost.") });
						write.reject(signal.reason);
					},
					{ once: true },
				);
			}
			// Aborting the pipe cancels a write that no reader has taken yet.
			// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/tests/identity-transform-stream-uaf-test.js#L24-L67
			pipe?.signal?.addEventListener(
				"abort",
				() => {
					if (pending !== write) return;
					pending = undefined;
					const reason: unknown = pipe.signal?.reason;
					end({ error: reason });
					write.reject(reason);
				},
				{ once: true },
			);
			if (pullWaiter !== undefined) wake();
			return promise;
		},
		close() {
			if (remaining !== undefined && remaining > 0n) {
				end({
					error: new TypeError("FixedLengthStream did not see all expected bytes before close()."),
				});
				return;
			}
			if (pipeIntoState(writable) !== undefined) keepLockedAfterPipe(writable);
			end("close");
		},
		abort(reason: unknown) {
			end({ error: internalReason(reason) });
		},
	}), strategy);

	markInternalReadable(readable, {
		cancelReason: internalReason,
		length: () => (options.expectedLength === undefined ? undefined : options.expectedLength - delivered),
	});
	markInternalWritable(writable, {
		toBytes: ownCopy,
		writesClosed: () => writesClosed || aborted,
		state: () => (isCloseQueued(writable) ? "closed" : undefined),
		// Code that aborts the writable closes it to later writes, where a
		// pipe's abort leaves its reason.
		aborting: () => {
			aborted = true;
		},
	});
	if (options.expectedLength !== undefined) recordExpectedLength(readable, options.expectedLength);
	return { readable, writable };
}

// workerd converts the strategy as a dictionary whose highWaterMark is a
// uint64, and narrows desiredSize to a 32-bit int.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/identity-transform-stream.c%2B%2B#L413-L426
function strategyHighWaterMark(strategy: unknown): bigint | undefined {
	if (strategy === undefined || strategy === null) return undefined;
	if ((typeof strategy !== "object" && typeof strategy !== "function")) {
		throw new TypeError(
			"Failed to construct 'IdentityTransformStream': constructor parameter 1 is not of type 'IdentityTransformStreamQueuingStrategy'.",
		);
	}
	const value: unknown = Reflect.get(strategy, "highWaterMark");
	return value === undefined ? undefined : toUint64(value);
}

function narrow(highWaterMark: bigint | undefined): number | undefined {
	return highWaterMark === undefined ? undefined : Number(BigInt.asIntN(32, highWaterMark));
}

const identityStates = new WeakMap<object, IdentityState>();

function identityState(stream: object): IdentityState {
	const state = identityStates.get(stream);
	if (state === undefined) throw new TypeError("Illegal invocation");
	return state;
}

function installPipe(stream: object, pipe: IdentityState): void {
	identityStates.set(stream, pipe);
	if (!replaceTransformSides(stream, pipe.readable, pipe.writable)) {
		// Without reachable Node.js state, the sides come from own accessors.
		for (const name of ["readable", "writable"] as const) {
			Object.defineProperty(stream, name, {
				configurable: true,
				enumerable: true,
				get: () => identityState(stream)[name],
			});
		}
	}
}

export class IdentityTransformStream extends TransformStream<
	ArrayBuffer | ArrayBufferView,
	Uint8Array
> {
	constructor(strategy?: IdentityTransformStreamQueuingStrategy) {
		const highWaterMark = narrow(strategyHighWaterMark(strategy));
		super();
		if (new.target === IdentityTransformStream) {
			installPipe(this, createIdentityPipe(nullPrototype({ highWaterMark, expectedLength: undefined })));
		}
	}
}

const maxSafeLength = BigInt(Number.MAX_SAFE_INTEGER);

// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/identity-transform-stream.c%2B%2B#L428-L447
export class FixedLengthStream extends IdentityTransformStream {
	constructor(expectedLength: number | bigint, strategy?: IdentityTransformStreamQueuingStrategy) {
		const length = toUint64(expectedLength);
		const strategyMark = strategyHighWaterMark(strategy);
		if (length > maxSafeLength) {
			throw new TypeError("FixedLengthStream requires an integer expected length less than 2^53.");
		}
		super();
		// The high-water mark is capped at the expected length.
		const capped = strategyMark === undefined || strategyMark < length ? strategyMark : length;
		installPipe(this, createIdentityPipe(nullPrototype({ highWaterMark: narrow(capped), expectedLength: length })));
	}
}

type Inspect = (value: unknown, options?: object) => string;

function isInspect(value: unknown): value is Inspect {
	return typeof value === "function";
}

// workerd brands its identity streams with their names, and inspects them
// as their two sides.
for (const Stream of [IdentityTransformStream, FixedLengthStream]) {
	markWorkerdClass(Stream, Stream.name);
	Object.defineProperty(Stream.prototype, Symbol.for("nodejs.util.inspect.custom"), {
		configurable: true,
		writable: true,
		value(this: IdentityTransformStream, depth: number, options: object, inspect: unknown): unknown {
			if (!isInspect(inspect)) return this;
			if (depth < 0) return `[${Stream.name}]`;
			const sides = { readable: this.readable, writable: this.writable };
			return `${Stream.name} ${inspect(sides, options)}`;
		},
	});
}

function isPartialFinalRead(result: unknown): result is { value: ArrayBufferView } {
	if (typeof result !== "object" || result === null) return false;
	const value: unknown = Reflect.get(result, "value");
	return (
		Reflect.get(result, "done") === true &&
		ArrayBuffer.isView(value) &&
		value.byteLength > 0
	);
}

// workerd adds readAtLeast() to BYOB readers. It converts the minimum as an
// int and checks it against the view, in elements and then in bytes. Node
// supports the same contract through the standard read(view, { min })
// option.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/readable.c%2B%2B#L95-L131
export function installReadAtLeast(ReaderClass: Function): void {
	const prototype: unknown = Reflect.get(ReaderClass, "prototype");
	if (typeof prototype !== "object" || prototype === null) return;
	if (Object.hasOwn(prototype, "readAtLeast")) return;
	const read: unknown = Reflect.get(prototype, "read");
	if (typeof read !== "function") return;
	Object.defineProperty(prototype, "readAtLeast", {
		configurable: true,
		enumerable: true,
		writable: true,
		value(this: unknown, minElements: unknown, view: unknown): Promise<unknown> {
			let min: number;
			try {
				min = toInt(minElements);
			} catch (error: unknown) {
				return Promise.reject(error);
			}
			const error = byobReadError("readAtLeast", view, min);
			if (error !== undefined) return Promise.reject(error);
			// Workerd resolves a partly filled read as not done when the stream
			// closes, and reports done on the next read.
			// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/tests/streams-test.js#L684-L720
			return Promise.resolve(Reflect.apply(read, this, [view, { min }])).then((result: unknown) =>
				isPartialFinalRead(result) ? { done: false, value: result.value } : result,
			);
		},
	});
}
