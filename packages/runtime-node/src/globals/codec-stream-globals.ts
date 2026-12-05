import { createRequire, syncBuiltinESMExports } from "node:module";

import {
	CompressionStream as CompressionStreamValue,
	DecompressionStream as DecompressionStreamValue,
} from "./compression-stream.js";
import {
	TextDecoderStream as TextDecoderStreamValue,
	TextEncoderStream as TextEncoderStreamValue,
} from "./encoding-stream.js";

// The declared types name the globals, so the emitted declarations resolve
// against the Cloudflare types in Worker code.
export const codecStreamGlobals: {
	CompressionStream: typeof CompressionStream;
	DecompressionStream: typeof DecompressionStream;
	TextDecoderStream: typeof TextDecoderStream;
	TextEncoderStream: typeof TextEncoderStream;
} = {
	CompressionStream: CompressionStreamValue,
	DecompressionStream: DecompressionStreamValue,
	TextDecoderStream: TextDecoderStreamValue,
	TextEncoderStream: TextEncoderStreamValue,
};

// workerd's node:stream/web exports the same classes as the globals. Node.js
// exports its own, so the module's exports are pointed at Orange's.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/streams/compression/api-surface.js#L98-L104
export function installStreamWebCodecAliases(): void {
	let streamWeb: unknown;
	try {
		streamWeb = createRequire(import.meta.url)("node:stream/web");
	} catch {
		return;
	}
	if (typeof streamWeb !== "object" || streamWeb === null) return;
	for (const [name, value] of Object.entries(codecStreamGlobals)) {
		const descriptor = Object.getOwnPropertyDescriptor(streamWeb, name);
		if (descriptor !== undefined && descriptor.configurable !== true && descriptor.writable !== true) {
			continue;
		}
		Object.defineProperty(streamWeb, name, {
			configurable: true,
			enumerable: true,
			value,
			writable: true,
		});
	}
	if (typeof syncBuiltinESMExports === "function") syncBuiltinESMExports();
}
