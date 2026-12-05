import {
	TextDecoder as NodeTextDecoder,
	TextEncoder as NodeTextEncoder,
} from "node:util";

import { bufferSourceBytes, isSharedArrayBuffer } from "./buffer-source.js";

interface DecoderConstructorOptions {
	fatal: boolean;
	ignoreBOM: boolean;
}

interface DecoderDecodeOptions {
	stream: boolean;
}

interface EncoderEncodeIntoResult {
	read: number;
	written: number;
}

const decoders = new WeakMap<TextDecoder, NodeTextDecoder>();
const encoders = new WeakMap<TextEncoder, NodeTextEncoder>();

function decoderFor(instance: TextDecoder): NodeTextDecoder {
	const decoder = decoders.get(instance);
	if (decoder === undefined) {
		throw new TypeError("Illegal invocation");
	}
	return decoder;
}

function encoderFor(instance: TextEncoder): NodeTextEncoder {
	const encoder = encoders.get(instance);
	if (encoder === undefined) {
		throw new TypeError("Illegal invocation");
	}
	return encoder;
}

// workerd decodes every BufferSource from its internal slots: shared memory
// too, and a detached buffer as no bytes. Node.js decodes a SharedArrayBuffer
// as an empty string, so shared bytes are copied first.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tests/encoding-test.js#L1237-L1261
function decoderInput(input: unknown): Uint8Array | undefined {
	if (input === undefined) return undefined;
	const bytes = bufferSourceBytes(input);
	if (bytes === undefined) throw new TypeError("The input is not a BufferSource.");
	return isSharedArrayBuffer(bytes.buffer) ? bytes.slice() : bytes;
}

export class TextDecoder {
	constructor(label?: string, options?: DecoderConstructorOptions) {
		try {
			decoders.set(this, new NodeTextDecoder(label, options));
		} catch (error: unknown) {
			if (error instanceof RangeError && label !== undefined) {
				throw new RangeError(`"${label}" is not a valid encoding.`);
			}
			throw error;
		}
	}

	decode(
		input?: ArrayBuffer | ArrayBufferView,
		options?: DecoderDecodeOptions,
	): string {
		try {
			return decoderFor(this).decode(decoderInput(input), options);
		} catch (error: unknown) {
			if (error instanceof TypeError) {
				throw new TypeError("Failed to decode input.");
			}
			throw error;
		}
	}

	get encoding(): string {
		return decoderFor(this).encoding;
	}

	get fatal(): boolean {
		return decoderFor(this).fatal;
	}

	get ignoreBOM(): boolean {
		return decoderFor(this).ignoreBOM;
	}
}

export class TextEncoder {
	constructor() {
		encoders.set(this, new NodeTextEncoder());
	}

	encode(input?: string): Uint8Array {
		return encoderFor(this).encode(input);
	}

	encodeInto(input: string, buffer: Uint8Array): EncoderEncodeIntoResult {
		return encoderFor(this).encodeInto(input, buffer);
	}

	get encoding(): string {
		return encoderFor(this).encoding;
	}
}
