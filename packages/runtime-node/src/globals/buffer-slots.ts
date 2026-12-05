// Reads buffer metadata from internal slots, as workerd's C++ does through V8,
// so own properties that shadow `byteLength`, `byteOffset` or `buffer` on a
// real buffer or view are never consulted.

import {
	isArrayBuffer as nodeIsArrayBuffer,
	isSharedArrayBuffer as nodeIsSharedArrayBuffer,
} from "node:util/types";

function getter(prototype: object, name: string): (this: unknown) => unknown {
	const get = Object.getOwnPropertyDescriptor(prototype, name)?.get;
	if (get === undefined) throw new Error(`The ${name} getter is missing`);
	return get;
}

const typedArrayPrototype: object = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayByteLength = getter(typedArrayPrototype, "byteLength");
const typedArrayByteOffset = getter(typedArrayPrototype, "byteOffset");
const typedArrayBuffer = getter(typedArrayPrototype, "buffer");
const dataViewByteLength = getter(DataView.prototype, "byteLength");
const dataViewByteOffset = getter(DataView.prototype, "byteOffset");
const dataViewBuffer = getter(DataView.prototype, "buffer");
const arrayBufferByteLength = getter(ArrayBuffer.prototype, "byteLength");
const sharedArrayBufferByteLength = getter(SharedArrayBuffer.prototype, "byteLength");

function number(read: () => unknown): number {
	try {
		const value = read();
		return typeof value === "number" ? value : 0;
	} catch {
		// A DataView over a detached or out-of-bounds buffer throws; workerd
		// reports such a view as zero-length.
		return 0;
	}
}

// Brand checks on the internal slot, without the exception a slot getter throws
// for every value of another type.
export function isSharedArrayBuffer(value: unknown): value is SharedArrayBuffer {
	return nodeIsSharedArrayBuffer(value);
}

export function isArrayBuffer(value: unknown): value is ArrayBuffer {
	return nodeIsArrayBuffer(value);
}

/** The byte length of a buffer or view from its internal slots. */
export function slotByteLength(value: ArrayBuffer | SharedArrayBuffer | ArrayBufferView): number {
	if (value instanceof DataView) return number(() => Reflect.apply(dataViewByteLength, value, []));
	if (ArrayBuffer.isView(value)) return number(() => Reflect.apply(typedArrayByteLength, value, []));
	if (isSharedArrayBuffer(value)) {
		return number(() => Reflect.apply(sharedArrayBufferByteLength, value, []));
	}
	return number(() => Reflect.apply(arrayBufferByteLength, value, []));
}

/**
 * A Uint8Array over the bytes a buffer or view covers, read from internal
 * slots. Detached or out-of-bounds views give an empty array.
 */
export function slotBytes(value: ArrayBuffer | SharedArrayBuffer | ArrayBufferView): Uint8Array {
	if (!ArrayBuffer.isView(value)) {
		const length = slotByteLength(value);
		return length === 0 ? new Uint8Array(0) : new Uint8Array(value, 0, length);
	}
	const length = slotByteLength(value);
	if (length === 0) return new Uint8Array(0);
	const isDataView = value instanceof DataView;
	const buffer: unknown = Reflect.apply(isDataView ? dataViewBuffer : typedArrayBuffer, value, []);
	const offset = number(() =>
		Reflect.apply(isDataView ? dataViewByteOffset : typedArrayByteOffset, value, []),
	);
	if (!(buffer instanceof ArrayBuffer) && !isSharedArrayBuffer(buffer)) return new Uint8Array(0);
	return new Uint8Array(buffer, offset, length);
}
