import { FixedLengthStream, IdentityTransformStream } from "./identity-transform-stream.js";
import { ByteLengthQueuingStrategy, CountQueuingStrategy } from "./queuing-strategy.js";
import { isStreamAsyncIterator } from "./stream-iterator.js";

function nodeClass(name: string): Function | undefined {
	const value: unknown = Reflect.get(globalThis, name);
	return typeof value === "function" ? value : undefined;
}

// Subclasses come before the classes they extend.
const unserializable: readonly (readonly [Function | undefined, string])[] = [
	[FixedLengthStream, "FixedLengthStream"],
	[IdentityTransformStream, "IdentityTransformStream"],
	[nodeClass("TransformStream"), "TransformStream"],
	[nodeClass("ReadableStreamDefaultController"), "ReadableStreamDefaultController"],
	[nodeClass("ReadableByteStreamController"), "ReadableByteStreamController"],
	[nodeClass("ReadableStreamDefaultReader"), "ReadableStreamDefaultReader"],
	[nodeClass("ReadableStreamBYOBReader"), "ReadableStreamBYOBReader"],
	[nodeClass("ReadableStreamBYOBRequest"), "ReadableStreamBYOBRequest"],
	[nodeClass("WritableStreamDefaultController"), "WritableStreamDefaultController"],
	[nodeClass("WritableStreamDefaultWriter"), "WritableStreamDefaultWriter"],
	[nodeClass("TransformStreamDefaultController"), "TransformStreamDefaultController"],
	[ByteLengthQueuingStrategy, "ByteLengthQueuingStrategy"],
	[CountQueuingStrategy, "CountQueuingStrategy"],
];

// A ReadableStream or WritableStream serializes only for RPC.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/readable.c%2B%2B#L739-L746
const rpcOnly: readonly (readonly [Function | undefined, string])[] = [
	[nodeClass("ReadableStream"), "ReadableStream"],
	[nodeClass("WritableStream"), "WritableStream"],
];

/**
 * The DataCloneError workerd's structuredClone() throws for a stream object,
 * or undefined for any other value. workerd transfers no stream object.
 */
export function streamCloneError(value: unknown, transfer: unknown): DOMException | undefined {
	// Index loops: Worker code may patch the array iterator and Array.prototype.
	if (Array.isArray(transfer)) {
		for (let index = 0; index < transfer.length; index++) {
			if (typeError(transfer[index]) !== undefined) {
				return new DOMException("Object is not transferable.", "DataCloneError");
			}
		}
	}
	return typeError(value);
}

function typeError(value: unknown): DOMException | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	if (isStreamAsyncIterator(value)) return notSerializable("ReadableStreamAsyncIterator");
	for (let index = 0; index < rpcOnly.length; index++) {
		// Index access, not destructuring, which would call the array iterator.
		const entry = rpcOnly[index];
		const type = entry[0];
		const name = entry[1];
		if (type !== undefined && value instanceof type) {
			return new DOMException(`${name} can only be serialized for RPC.`, "DataCloneError");
		}
	}
	for (let index = 0; index < unserializable.length; index++) {
		// Index access, not destructuring, which would call the array iterator.
		const entry = unserializable[index];
		const type = entry[0];
		const name = entry[1];
		if (type !== undefined && value instanceof type) return notSerializable(name);
	}
	return undefined;
}

function notSerializable(name: string): DOMException {
	return new DOMException(
		`Could not serialize object of type "${name}". This type does not support serialization.`,
		"DataCloneError",
	);
}
