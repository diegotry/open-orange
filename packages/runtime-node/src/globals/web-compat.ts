// Aligns Node.js web-platform classes with workerd where workerd differs on
// purpose. Orange installs these same Node classes as Worker globals, so the
// patches apply at the global boundary.

import {
	convertReadableArguments,
	convertTransformArguments,
	convertWritableArguments,
} from "./stream-arguments.js";

const nativeQueueMicrotask = globalThis.queueMicrotask;

interface ByteStreamController {
	readonly byobRequest: { respond(bytesWritten: number): void } | null;
	close(): void;
}

function isByteStreamControllerConstructor(
	value: unknown,
): value is { prototype: ByteStreamController } {
	if (typeof value !== "function") return false;
	const prototype: unknown = Reflect.get(value, "prototype");
	return (
		typeof prototype === "object" &&
		prototype !== null &&
		typeof Reflect.get(prototype, "close") === "function"
	);
}

// Requests this drain answered. The source may still respond(0) to one, as
// workerd keeps the request until the source responds.
const drainedRequests = new WeakSet<object>();

function installByteStreamCloseDrain(): void {
	const controller: unknown = Reflect.get(globalThis, "ReadableByteStreamController");
	if (!isByteStreamControllerConstructor(controller)) {
		throw new Error("Node.js does not provide the required ReadableByteStreamController global");
	}
	// Without the pedantic_wpt flag, workerd completes pending BYOB reads with
	// the bytes filled so far when the source closes the stream, so a source
	// does not have to respond to the outstanding request. A source that does
	// respond in the same turn still can, so the drain waits one microtask.
	// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/streams/queue.c%2B%2B#L1053-L1068
	const close = controller.prototype.close;
	Object.defineProperty(controller.prototype, "close", {
		configurable: true,
		enumerable: true,
		value: function closeAndDrain(this: ByteStreamController): void {
			Reflect.apply(close, this, []);
			nativeQueueMicrotask(() => {
				const request = this.byobRequest;
				if (request === null) return;
				try {
					request.respond(0);
					drainedRequests.add(request);
				} catch {
					// The stream errored or the request was invalidated in between.
				}
			});
		},
		writable: true,
	});
}

type StreamKind = "readable" | "transform" | "writable";

function isObject(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

const expectedLengths = new WeakMap<object, bigint>();

// Records the declared byte length of a stream body. Workerd sends it as the
// Content-Length of a request or response that uses the stream.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/streams/standard.c%2B%2B#L3743-L3746
export function recordExpectedLength(stream: object, length: bigint): void {
	expectedLengths.set(stream, length);
}

export function expectedLengthOf(stream: object): bigint | undefined {
	return expectedLengths.get(stream);
}

export function workerdStreamConstructor<Constructor extends Function>(
	native: Constructor,
	kind: StreamKind,
): Constructor {
	// Forwarding toString keeps the class source visible, as for workerd's
	// JavaScript stream classes, instead of a Proxy's "[native code]".
	const toString = (): string => Function.prototype.toString.call(native);
	return new Proxy(native, {
		get(target, key, receiver) {
			return key === "toString" ? toString : Reflect.get(target, key, receiver);
		},
		construct(target, args, newTarget) {
			const converted =
				kind === "readable"
					? convertReadableArguments(args[0], args[1])
					: kind === "writable"
						? convertWritableArguments(args[0], args[1])
						: convertTransformArguments(args[0], args[1], args[2]);
			const stream: object = Reflect.construct(target, converted.args, newTarget);
			const { expectedLength } = converted;
			if (expectedLength !== undefined) {
				// A transformer's expectedLength describes its readable side.
				// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/transform.c%2B%2B#L38-L58
				const readable: unknown = kind === "transform" ? Reflect.get(stream, "readable") : stream;
				if (isObject(readable)) recordExpectedLength(readable, expectedLength);
			}
			return stream;
		},
	});
}

const NativeBlob = Blob;
const NativeReadableStream = ReadableStream;

// Workerd also caps a Blob at 128 MiB, a Cloudflare quota that Orange does not copy. Node's own
// buffer limit still applies. Workerd rejects resizable buffers only under the
// no_resizable_array_buffer_in_blob flag, which is off by default.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/blob.c%2B%2B#L23-L66
export function workerdBlobConstructor<Constructor extends Function>(
	native: Constructor,
): Constructor {
	return new Proxy(native, {
		construct(target, args, newTarget) {
			const [parts, options] = args;
			// Node.js converts `endings: "native"` as workerd does on Linux, so only workerd's
			// message for a value outside the enum differs.
			// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/blob.c%2B%2B#L20-L29
			if (typeof options === "object" && options !== null) {
				const endings: unknown = Reflect.get(options, "endings");
				if (endings !== undefined && endings !== "transparent" && endings !== "native") {
					throw new TypeError(
						`The provided value '${String(endings)}' is not a valid enum value of type EndingType.`,
					);
				}
			}
			return Reflect.construct(target, args, newTarget);
		},
	});
}

function installBlobStream(): void {
	// Workerd streams a Blob from one memory source, so a reader gets the whole
	// content in one chunk; Node.js yields one chunk per blob part.
	// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/blob.c%2B%2B#L277-L283
	// Bun's `stream` is writable but not configurable, so only its value changes.
	Object.defineProperty(NativeBlob.prototype, "stream", {
		value: function stream(this: Blob): ReadableStream<Uint8Array> {
			const blob = this;
			return new NativeReadableStream({
				async pull(controller) {
					const bytes = new Uint8Array(await blob.arrayBuffer());
					if (bytes.byteLength > 0) controller.enqueue(bytes);
					controller.close();
				},
				type: "bytes",
			});
		},
	});
}

function installBlobSlice(): void {
	// Workerd's slice() returns a plain Blob. Node.js 22 returns an internal
	// TransferableBlob subclass instead, which Durable Object RPC rejects because
	// Cap'n Web slices a received Blob to set its type. Node.js 24 returns a plain
	// Blob, so it keeps its own slice().
	// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/blob.c%2B%2B#L201-L210
	const nativeSlice = NativeBlob.prototype.slice;
	if (Object.getPrototypeOf(new NativeBlob([]).slice()) === NativeBlob.prototype) return;
	Object.defineProperty(NativeBlob.prototype, "slice", {
		value: function slice(this: Blob, ...args: unknown[]): Blob {
			const sliced: Blob = Reflect.apply(nativeSlice, this, args);
			// Only the prototype differs, so this keeps the slice's bytes, type and
			// clone support. Wrapping it in a new Blob would nest one Blob per slice.
			Object.setPrototypeOf(sliced, NativeBlob.prototype);
			return sliced;
		},
	});
}

function isInvalidatedRequestError(error: unknown): boolean {
	return (
		error instanceof TypeError &&
		Reflect.get(error, "code") === "ERR_INVALID_STATE" &&
		error.message.includes("invalidated")
	);
}

function installByobRequestInvalidatedMessage(): void {
	const request: unknown = Reflect.get(globalThis, "ReadableStreamBYOBRequest");
	if (typeof request !== "function") {
		throw new Error("Node.js does not provide the required ReadableStreamBYOBRequest global");
	}
	const prototype: unknown = Reflect.get(request, "prototype");
	if (typeof prototype !== "object" || prototype === null) {
		throw new Error("Node.js ReadableStreamBYOBRequest has no prototype");
	}
	// Workerd reports a used BYOB request with its own message.
	// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/streams/standard.c%2B%2B#L2469-L2470
	for (const name of ["respond", "respondWithNewView"]) {
		const method: unknown = Reflect.get(prototype, name);
		if (typeof method !== "function") {
			throw new Error(`Node.js ReadableStreamBYOBRequest.${name} is missing`);
		}
		Object.defineProperty(prototype, name, {
			configurable: true,
			enumerable: true,
			value: {
				[name](this: unknown, ...args: unknown[]): unknown {
					if (
						name === "respond" &&
						typeof this === "object" &&
						this !== null &&
						drainedRequests.has(this) &&
						Number(args[0]) === 0
					) {
						return undefined;
					}
					try {
						return Reflect.apply(method, this, args);
					} catch (error: unknown) {
						if (isInvalidatedRequestError(error)) {
							throw new TypeError("This ReadableStreamBYOBRequest has been invalidated.");
						}
						throw error;
					}
				},
			}[name],
			writable: true,
		});
	}
}

installByobRequestInvalidatedMessage();
installBlobStream();
installBlobSlice();
installByteStreamCloseDrain();
