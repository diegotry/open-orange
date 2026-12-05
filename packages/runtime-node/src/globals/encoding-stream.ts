// TextEncoderStream and TextDecoderStream as workerd's C++ classes behave:
// TransformStream subclasses whose transformer runs the codec, with the
// writable's default high-water mark of 1 and the readable's of 0.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/encoding.c%2B%2B#L42-L182
import { bufferSourceBytes, isArrayBuffer } from "./buffer-source.js";
import { TextDecoder } from "./encoding.js";
import { TransformStream } from "./native.js";

function nullPrototype<Value extends object>(value: Value): Value {
	return Object.assign(Object.create(null), value);
}

function controllerMethod(name: string): Function | undefined {
	const controller: unknown = Reflect.get(globalThis, "TransformStreamDefaultController");
	const prototype: unknown =
		typeof controller === "function" ? Reflect.get(controller, "prototype") : undefined;
	const method: unknown =
		typeof prototype === "object" && prototype !== null ? Reflect.get(prototype, name) : undefined;
	// The agentOS VM does not expose TransformStreamDefaultController, so enqueue() reads the method
	// from the controller there.
	return typeof method === "function" ? method : undefined;
}

// Captured once, so a Worker that later replaces the prototype method cannot
// rewrite what the codec enqueues, as with workerd's C++ controller.
const controllerEnqueue = controllerMethod("enqueue");

function enqueue(controller: unknown, chunk: unknown): void {
	Reflect.apply(controllerEnqueue ?? Reflect.get(Object(controller), "enqueue"), controller, [chunk]);
}

function illegalInvocation(): TypeError {
	return new TypeError("Illegal invocation: function called with incorrect `this` reference.");
}

// A JSG class whose prototype inherits readable and writable from
// TransformStream.prototype.
function jsgClass<Constructor extends Function>(
	constructor: Constructor,
	name: string,
	accessors: Record<string, (this: unknown) => unknown>,
): Constructor {
	Object.defineProperty(constructor, "name", { value: name });
	Object.defineProperty(constructor, "length", { value: 0 });
	const prototype: unknown = Reflect.get(constructor, "prototype");
	if (typeof prototype !== "object" || prototype === null) {
		throw new Error(`${name} has no prototype`);
	}
	Object.setPrototypeOf(prototype, TransformStream.prototype);
	for (const [key, get] of Object.entries(accessors)) {
		Object.defineProperty(prototype, key, { configurable: true, enumerable: true, get });
	}
	Object.defineProperty(prototype, Symbol.toStringTag, { configurable: true, value: name });
	// The source text stays visible instead of JSG's native code: workerd's
	// TypeScript streams print their source, and the upstream suites pin both.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tests/ts-webstreams-test.js#L32-L56
	return constructor;
}

const replacement = Uint8Array.of(0xef, 0xbf, 0xbd);
const utf8 = new TextEncoder();
const encoderStreams = new WeakSet<object>();

function isLeadSurrogate(unit: number): boolean {
	return unit >= 0xd800 && unit <= 0xdbff;
}

function TextEncoderStreamFunction(this: unknown): object {
	if (new.target === undefined) {
		throw new TypeError(
			"Failed to construct 'TextEncoderStream': Please use the 'new' operator, this DOM object constructor cannot be called as a function.",
		);
	}
	// A high surrogate at the end of a chunk waits for the next chunk, so a pair
	// split across writes encodes as one code point.
	let pending: string | undefined;
	const transformer = nullPrototype({
		transform(chunk: unknown, controller: unknown): void {
			let text = `${chunk}`;
			if (text.length === 0) return;
			if (pending !== undefined) {
				text = pending + text;
				pending = undefined;
			}
			if (isLeadSurrogate(text.charCodeAt(text.length - 1))) {
				pending = text.slice(-1);
				text = text.slice(0, -1);
			}
			if (text.length > 0) enqueue(controller, utf8.encode(text));
		},
		flush(controller: unknown): void {
			if (pending === undefined) return;
			pending = undefined;
			enqueue(controller, replacement.slice());
		},
	});
	const stream: object = Reflect.construct(TransformStream, [transformer], new.target);
	encoderStreams.add(stream);
	return stream;
}

const decoders = new WeakMap<object, TextDecoder>();

function decoderOf(stream: unknown): TextDecoder {
	const decoder =
		typeof stream === "object" && stream !== null ? decoders.get(stream) : undefined;
	if (decoder === undefined) throw illegalInvocation();
	return decoder;
}

const badChunkMessage =
	"This TransformStream is being used as a byte stream, but received a value that is not a BufferSource.";

// Without pedantic_wpt, workerd's decoder stream is fatal unless an options
// bag sets `fatal`, so `{}` selects fatal mode while no options do not.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/encoding.c%2B%2B#L127-L137
function decoderOptions(options: unknown): { fatal: boolean; ignoreBOM: boolean } | undefined {
	if (options === undefined || options === null) return undefined;
	const fatal: unknown = Reflect.get(Object(options), "fatal");
	const ignoreBOM: unknown = Reflect.get(Object(options), "ignoreBOM");
	return {
		fatal: fatal === undefined ? true : Boolean(fatal),
		ignoreBOM: Boolean(ignoreBOM),
	};
}

function TextDecoderStreamFunction(this: unknown, ...args: unknown[]): object {
	if (new.target === undefined) {
		throw new TypeError(
			"Failed to construct 'TextDecoderStream': Please use the 'new' operator, this DOM object constructor cannot be called as a function.",
		);
	}
	const [label, options] = args;
	const decoder = new TextDecoder(
		label === undefined ? undefined : `${label}`,
		decoderOptions(options),
	);
	const transformer = nullPrototype({
		// The transform reads the chunk's bytes when it runs, not at write().
		transform(chunk: unknown, controller: unknown): void {
			const bytes = isArrayBuffer(chunk) || ArrayBuffer.isView(chunk) ? bufferSourceBytes(chunk) : undefined;
			if (bytes === undefined) throw new TypeError(badChunkMessage);
			const text = decoder.decode(bytes, { stream: true });
			if (text.length > 0) enqueue(controller, text);
		},
		flush(controller: unknown): void {
			const text = decoder.decode();
			if (text.length > 0) enqueue(controller, text);
		},
	});
	const stream: object = Reflect.construct(TransformStream, [transformer], new.target);
	decoders.set(stream, decoder);
	return stream;
}

const TextEncoderStreamClass = jsgClass(TextEncoderStreamFunction, "TextEncoderStream", {
	encoding(this: unknown): string {
		if (typeof this !== "object" || this === null || !encoderStreams.has(this)) {
			throw illegalInvocation();
		}
		return "utf-8";
	},
});

const TextDecoderStreamClass = jsgClass(TextDecoderStreamFunction, "TextDecoderStream", {
	encoding(this: unknown): string {
		return decoderOf(this).encoding;
	},
	fatal(this: unknown): boolean {
		return decoderOf(this).fatal;
	},
	ignoreBOM(this: unknown): boolean {
		return decoderOf(this).ignoreBOM;
	},
});

// SAFETY: the class implements the declared TextEncoderStream: a TransformStream with its accessors.
const TextEncoderStreamValue = TextEncoderStreamClass as unknown as typeof TextEncoderStream;
// SAFETY: the class implements the declared TextDecoderStream: a TransformStream with its accessors.
const TextDecoderStreamValue = TextDecoderStreamClass as unknown as typeof TextDecoderStream;

// The exports are aliases, so `typeof TextEncoderStream` above names the declared
// Cloudflare global, not a constant of this module.
export { TextDecoderStreamValue as TextDecoderStream, TextEncoderStreamValue as TextEncoderStream };
