import {
	isArrayBuffer,
	isArrayBufferView,
	isNativeError,
	isProxy,
	isSharedArrayBuffer,
} from "node:util/types";

import { CompressionStream, DecompressionStream } from "./compression-stream.js";
import { DigestStream } from "./digest-stream.js";
import { DOMException } from "./dom-exception.js";
import { TextDecoderStream, TextEncoderStream } from "./encoding-stream.js";
import { TextDecoder, TextEncoder } from "./encoding.js";
import { Headers, Request, Response } from "./http.js";
import { structuredClone as nodeStructuredClone } from "./native.js";
import { nodeWebGlobals } from "./node-web.js";
import { uncloneablePlatformObjectError } from "./platform-clone.js";
import { streamCloneError } from "./stream-clone.js";

export interface StructuredCloneOptions {
	transfer?: unknown;
}

// Captured at load: Worker code may replace these globals, and its errors
// must still be the real TypeError.
const RealTypeError = TypeError;
const defineProperty = Object.defineProperty;
const arrayValues = Array.prototype[Symbol.iterator];

const illegalInvocation =
	"Illegal invocation: function called with incorrect `this` reference. See " +
	"https://developers.cloudflare.com/workers/observability/errors/#illegal-invocation-errors for details.";

// Platform objects that workerd's serializer rejects. File is checked before
// Node's structured clone, which would otherwise accept it.
const nonSerializableTypes: readonly [Function, string][] = [
	[CompressionStream, "CompressionStream"],
	[DecompressionStream, "DecompressionStream"],
	[DigestStream, "DigestStream"],
	[TextDecoderStream, "TextDecoderStream"],
	[TextEncoderStream, "TextEncoderStream"],
	[nodeWebGlobals.File, "File"],
	[Response, "Response"],
	[TextDecoder, "TextDecoder"],
	[TextEncoder, "TextEncoder"],
];

function dataCloneError(message: string): DOMException {
	return new DOMException(message, "DataCloneError");
}

// workerd's structuredClone() is a method of the global scope: undefined,
// null and a global object are its only receivers.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/structured-clone/AGENTS.md#L44-L48
function isGlobalScopeReceiver(receiver: unknown): boolean {
	if (receiver === undefined || receiver === null) return true;
	return typeof receiver === "object" && Reflect.get(receiver, "globalThis") === receiver;
}

// JSG converts the options as a dictionary whose `transfer` is an Array, read
// by index and not through its iterator. Proxies and other iterables are
// rejected.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/structured-clone/AGENTS.md#L34-L37
function transferList(options: unknown): ArrayBuffer[] | undefined {
	if (options === undefined || options === null) return undefined;
	if (typeof options !== "object" && typeof options !== "function") {
		throw new RealTypeError(
			"Failed to execute 'structuredClone' on 'ServiceWorkerGlobalScope': parameter 2 is not of type 'StructuredCloneOptions'.",
		);
	}
	const transfer: unknown = Reflect.get(options, "transfer");
	if (transfer === undefined) return undefined;
	if (!Array.isArray(transfer) || isProxy(transfer)) {
		throw new RealTypeError(
			"Incorrect type for the 'transfer' field on 'StructuredCloneOptions': the provided value is not of type 'Array'.",
		);
	}
	const items: unknown[] = [];
	const length = transfer.length;
	for (let index = 0; index < length; index++) items[index] = transfer[index];
	const buffers: ArrayBuffer[] = [];
	for (let index = 0; index < length; index++) {
		const buffer = transferredBuffer(items[index]);
		if (!buffers.includes(buffer)) buffers[buffers.length] = buffer;
	}
	return buffers;
}

function isDetached(buffer: ArrayBuffer): boolean {
	return Reflect.get(buffer, "detached") === true;
}

// Node's structuredClone() reads the transfer list through its iterator. An
// own iterator keeps Worker patches of Array.prototype out of the call.
function nodeTransferOptions(buffers: ArrayBuffer[]): { transfer: ArrayBuffer[] } {
	const transfer: ArrayBuffer[] = [];
	for (let index = 0; index < buffers.length; index++) {
		// Duplicates and detached buffers are accepted, where the spec says
		// DataCloneError. Node rejects both, so they are left out.
		if (!isDetached(buffers[index])) transfer[transfer.length] = buffers[index];
	}
	defineProperty(transfer, Symbol.iterator, { value: arrayValues });
	return { transfer };
}

// Only ArrayBuffers transfer; a view transfers its buffer.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/jsg/ser.c%2B%2B#L623-L646
function transferredBuffer(item: unknown): ArrayBuffer {
	const buffer: unknown = isArrayBufferView(item) ? item.buffer : item;
	if (isArrayBuffer(buffer)) return buffer;
	if (isSharedArrayBuffer(buffer) || (typeof item === "object" && item !== null) || typeof item === "function") {
		throw dataCloneError("Object is not transferable.");
	}
	throw new RealTypeError("Object is not transferable");
}

// Mirrors workerd's structuredClone(): Headers round-trip, unsupported
// platform objects fail with DataCloneError, and a repeated transfer entry is
// accepted.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/tests/global-scope-test.js#L214-L352
function cloneValue(value: unknown, transfer: ArrayBuffer[] | undefined): unknown {
	if (value instanceof Headers) return new Headers(value);
	// workerd serializes a Request as its URL plus an init dict. A body is a
	// stream, which only RPC can transfer.
	// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/http.c%2B%2B#L770-L842
	if (value instanceof Request) {
		if (value.body !== null) {
			throw dataCloneError(
				'Could not serialize object of type "ReadableStream". This type does not support serialization.',
			);
		}
		return new Request(value);
	}
	if (typeof value === "object" && value !== null) {
		// An index loop: Worker code may patch the array iterator.
		for (let index = 0; index < nonSerializableTypes.length; index++) {
			const entry = nonSerializableTypes[index];
			if (value instanceof entry[0]) {
				throw dataCloneError(
					`Could not serialize object of type "${entry[1]}". This type does not support serialization.`,
				);
			}
		}
	}
	// After the platform types: CompressionStream and the encoding streams are TransformStreams, and
	// their errors name their own class.
	const streamError = streamCloneError(value, transfer);
	if (streamError !== undefined) throw streamError;
	const platformError = uncloneablePlatformObjectError(value);
	if (platformError !== undefined) throw platformError;
	if (value instanceof DOMException) return cloneDOMException(value, transfer);
	if (transfer === undefined) {
		return isNativeError(value) ? cloneError(value) : nodeStructuredClone(value);
	}
	// workerd transfers a detached buffer as an empty one. Node cannot write a
	// detached buffer, so only the top-level value gets this.
	if (isArrayBuffer(value) && isDetached(value) && transfer.includes(value)) return new ArrayBuffer(0);
	return nodeStructuredClone(value, nodeTransferOptions(transfer));
}

class GlobalScopeMethods {
	static structuredClone<Value>(value: Value, options?: StructuredCloneOptions): Value;
	static structuredClone(this: unknown, ...args: unknown[]): unknown {
		// The receiver is checked before any argument is read.
		if (!isGlobalScopeReceiver(this)) throw new RealTypeError(illegalInvocation);
		if (args.length === 0) {
			throw new RealTypeError(
				"Failed to execute 'structuredClone' on 'ServiceWorkerGlobalScope': parameter 1 is not of type 'Value'.",
			);
		}
		// The transfer list is read before the value is serialized.
		const transfer = transferList(args[1]);
		return cloneValue(args[0], transfer);
	}
}

// A static method: like workerd's, it has no `prototype`, is not a
// constructor, and its length is 0.
export const structuredClone = GlobalScopeMethods.structuredClone;

// workerd defines structuredClone on ServiceWorkerGlobalScope.prototype, not
// on the global itself, so Worker code can shadow and delete it.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/structured-clone/api-surface.js#L13-L34
export function installStructuredClonePlacement(target: object): void {
	const prototype: unknown = Reflect.getPrototypeOf(target);
	if (typeof prototype !== "object" || prototype === null || prototype === Object.prototype) return;
	if (!Reflect.defineProperty(prototype, "structuredClone", {
		configurable: true,
		enumerable: true,
		value: structuredClone,
		writable: true,
	})) return;
	if (Reflect.get(target, "structuredClone") === structuredClone) {
		Reflect.deleteProperty(target, "structuredClone");
	}
}

// With enhanced_error_serialization, workerd copies every own property except
// name and message onto a plain object with [[Set]], then recreates each one
// on the clone with CreateDataProperty. Node.js keeps only the standard fields.
// Errors nested inside other values still clone with Node.js semantics.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/jsg/ser.c%2B%2B#L240-L288
function cloneError(error: Error): Error {
	const ownProperties: Record<PropertyKey, unknown> = {};
	for (const key of Reflect.ownKeys(error)) {
		if (key === "name" || key === "message" || typeof key === "symbol") continue;
		ownProperties[key] = Reflect.get(error, key);
	}
	const clone = nodeStructuredClone(error);
	const clonedProperties = nodeStructuredClone(ownProperties);
	for (const key of Object.keys(clonedProperties)) {
		defineProperty(clone, key, {
			configurable: true,
			enumerable: true,
			value: clonedProperties[key],
			writable: true,
		});
	}
	return clone;
}

function domExceptionAttribute(name: "message" | "name"): (error: DOMException) => string {
	const getter = Reflect.getOwnPropertyDescriptor(DOMException.prototype, name)?.get;
	// The agentOS VM's DOMException keeps name and message elsewhere, so read them as properties there.
	if (getter === undefined) return (error) => String(Reflect.get(error, name));
	return (error) => String(Reflect.apply(getter, error, []));
}
const domExceptionName = domExceptionAttribute("name");
const domExceptionMessage = domExceptionAttribute("message");

function isArrayIndex(key: string): boolean {
	const index = Number(key);
	return String(index) === key && Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1;
}

// A DOMException clones as a DOMException, whatever its class, with its own
// stack as whatever value it holds (or none), and, with
// enhanced_error_serialization, its other own string-keyed properties that are
// not indices, including those that shadow its attributes. Node.js keeps only
// name, message and stack. A DOMException nested in another value still
// clones with Node.js semantics.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/jsg/ser.c%2B%2B#L484-L531
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/jsg/ser.c%2B%2B#L1037-L1059
function cloneDOMException(error: DOMException, transfer: ArrayBuffer[] | undefined): DOMException {
	const hasStack = Object.hasOwn(error, "stack");
	const keys: string[] = [];
	const values: unknown[] = [hasStack ? Reflect.get(error, "stack") : undefined];
	for (const key of Reflect.ownKeys(error)) {
		if (typeof key !== "string" || key === "stack" || isArrayIndex(key)) continue;
		keys[keys.length] = key;
		values[values.length] = Reflect.get(error, key);
	}
	const cloned = nodeStructuredClone(values, transfer === undefined ? undefined : nodeTransferOptions(transfer));
	const clone = new DOMException(domExceptionMessage(error), domExceptionName(error));
	if (hasStack) {
		defineProperty(clone, "stack", { configurable: true, enumerable: false, value: cloned[0], writable: true });
	} else {
		Reflect.deleteProperty(clone, "stack");
	}
	for (let index = 0; index < keys.length; index++) {
		// A DOMException polyfill, as in the agentOS VM, can own name or message as a fixed property.
		const existing = Reflect.getOwnPropertyDescriptor(clone, keys[index]);
		if (existing?.configurable === false) {
			if (existing.writable === true) Reflect.set(clone, keys[index], cloned[index + 1]);
			continue;
		}
		defineProperty(clone, keys[index], {
			configurable: true,
			enumerable: true,
			value: cloned[index + 1],
			writable: true,
		});
	}
	return clone;
}
