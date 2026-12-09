// Reads the bytes of a BufferSource from its internal slots, as workerd's
// jsg::JsBufferSource does, so shadowing `buffer`, `byteOffset` or
// `byteLength` getters on a chunk are never consulted.

import { intrinsics } from "./intrinsics.js";

const typedArrayPrototype = Reflect.getPrototypeOf(Uint8Array.prototype);
if (typedArrayPrototype === null) throw new Error("%TypedArray%.prototype is missing");

function intrinsicGetter(prototype: object, name: string): (this: unknown) => unknown {
	const getter = Object.getOwnPropertyDescriptor(prototype, name)?.get;
	if (getter === undefined) throw new Error(`${name} has no getter`);
	return getter;
}

const arrayBufferByteLength = intrinsicGetter(ArrayBuffer.prototype, "byteLength");
const sharedArrayBufferByteLength = (): ((this: unknown) => unknown) =>
	intrinsics().sharedArrayBufferByteLength;
const typedArrayBuffer = intrinsicGetter(typedArrayPrototype, "buffer");
const typedArrayByteOffset = intrinsicGetter(typedArrayPrototype, "byteOffset");
const typedArrayByteLength = intrinsicGetter(typedArrayPrototype, "byteLength");
const dataViewBuffer = intrinsicGetter(DataView.prototype, "buffer");
const dataViewByteOffset = intrinsicGetter(DataView.prototype, "byteOffset");
const dataViewByteLength = intrinsicGetter(DataView.prototype, "byteLength");

function byteLengthOf(getter: (this: unknown) => unknown, value: unknown): number | undefined {
	try {
		const length: unknown = Reflect.apply(getter, value, []);
		return typeof length === "number" ? length : undefined;
	} catch {
		return undefined;
	}
}

export function isArrayBuffer(value: unknown): value is ArrayBuffer {
	return byteLengthOf(arrayBufferByteLength, value) !== undefined;
}

export function isSharedArrayBuffer(value: unknown): value is SharedArrayBuffer {
	return byteLengthOf(sharedArrayBufferByteLength(), value) !== undefined;
}

const empty = new Uint8Array(0);

// A Uint8Array over the current bytes of an ArrayBuffer, SharedArrayBuffer or
// view, or undefined when the value is none of those. A detached buffer, or a
// view that a resize left out of bounds, has no bytes.
export function bufferSourceBytes(value: unknown): Uint8Array | undefined {
	const bufferLength =
		byteLengthOf(arrayBufferByteLength, value) ?? byteLengthOf(sharedArrayBufferByteLength(), value);
	if (bufferLength !== undefined) {
		// SAFETY: one of the intrinsic byteLength getters accepted the value, so it is an
		// ArrayBuffer or a SharedArrayBuffer.
		return bufferLength === 0 ? empty : new Uint8Array(value as ArrayBufferLike, 0, bufferLength);
	}
	if (!ArrayBuffer.isView(value)) return undefined;
	const [bufferOf, offsetOf, lengthOf] =
		byteLengthOf(typedArrayByteLength, value) === undefined
			? [dataViewBuffer, dataViewByteOffset, dataViewByteLength]
			: [typedArrayBuffer, typedArrayByteOffset, typedArrayByteLength];
	try {
		const length: unknown = Reflect.apply(lengthOf, value, []);
		if (typeof length !== "number" || length === 0) return empty;
		const buffer: unknown = Reflect.apply(bufferOf, value, []);
		const offset: unknown = Reflect.apply(offsetOf, value, []);
		if (typeof offset !== "number") return empty;
		// SAFETY: the intrinsic buffer getter of a view returns its ArrayBuffer or
		// SharedArrayBuffer.
		return new Uint8Array(buffer as ArrayBufferLike, offset, length);
	} catch {
		// A DataView over a detached or shrunk buffer throws from its getters.
		return empty;
	}
}
