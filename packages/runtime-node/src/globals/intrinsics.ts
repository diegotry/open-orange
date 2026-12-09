// Intrinsics that Orange keeps using after Worker code runs. They are read
// once, so a Worker that replaces SharedArrayBuffer or WebAssembly cannot
// change how Orange reads buffers, decodes errors, or compiles Wasm.
//
// installCloudflareGlobals reads them before any Worker code runs. They are
// never read at module load: V8 has no SharedArrayBuffer or WebAssembly global
// while agentOS builds a module snapshot of the dynamic Worker child.

import type { WebAssemblyNamespace } from "./webassembly.js";

interface Intrinsics {
	sharedArrayBufferByteLength: (this: unknown) => unknown;
	webAssembly: WebAssemblyNamespace;
	webAssemblyErrors: {
		CompileError: ErrorConstructor | undefined;
		LinkError: ErrorConstructor | undefined;
		RuntimeError: ErrorConstructor | undefined;
	};
}

let captured: Intrinsics | undefined;

function isWebAssemblyNamespace(value: unknown): value is WebAssemblyNamespace {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	return [
		"CompileError",
		"Global",
		"Instance",
		"Memory",
		"Module",
		"RuntimeError",
		"Table",
		"instantiate",
		"validate",
	].every((name) => typeof Reflect.get(value, name) === "function");
}

function capture(): Intrinsics {
	const byteLength = Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, "byteLength")?.get;
	if (byteLength === undefined) throw new Error("byteLength has no getter");
	// Preserve Node's full namespace (including host-only helpers used by
	// Undici), while exposing only the Cloudflare-visible contract to Orange code.
	const webAssembly: unknown = Reflect.get(globalThis, "WebAssembly");
	if (!isWebAssemblyNamespace(webAssembly)) {
		throw new Error("Node.js does not provide the required WebAssembly global");
	}
	const error = (name: string): ErrorConstructor | undefined =>
		Reflect.get(webAssembly, name) as ErrorConstructor | undefined;
	return {
		sharedArrayBufferByteLength: byteLength,
		webAssembly,
		webAssemblyErrors: {
			CompileError: error("CompileError"),
			LinkError: error("LinkError"),
			RuntimeError: error("RuntimeError"),
		},
	};
}

/** The intrinsics, read on the first call. */
export function intrinsics(): Intrinsics {
	captured ??= capture();
	return captured;
}
