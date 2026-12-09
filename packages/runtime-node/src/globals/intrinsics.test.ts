import assert from "node:assert/strict";
import test from "node:test";

import { UnsafeEval } from "../bindings/unsafe-eval.js";
import { TextDecoder } from "./encoding.js";
import { installCloudflareGlobals } from "./install.js";

test("Orange keeps decoding text and compiling Wasm after Worker code replaces SharedArrayBuffer and WebAssembly", () => {
	const NativeWebAssembly: unknown = Reflect.get(globalThis, "WebAssembly");
	const NativeModule: unknown = Reflect.get(Object(NativeWebAssembly), "Module");
	const NativeSharedArrayBuffer = SharedArrayBuffer;
	installCloudflareGlobals({});
	// What a Worker's top-level code may do before Orange first decodes a chunk or compiles Wasm.
	Reflect.set(globalThis, "SharedArrayBuffer", undefined);
	Reflect.set(globalThis, "WebAssembly", undefined);
	try {
		assert.equal(new TextDecoder().decode(new Uint8Array([104, 105])), "hi");
		const shared = new Uint8Array(new NativeSharedArrayBuffer(2));
		shared.set([111, 107]);
		assert.equal(new TextDecoder().decode(shared), "ok");
		const module = new UnsafeEval().newWasmModule(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
		assert.ok(typeof NativeModule === "function" && module instanceof NativeModule);
	} finally {
		Reflect.set(globalThis, "SharedArrayBuffer", NativeSharedArrayBuffer);
		Reflect.set(globalThis, "WebAssembly", NativeWebAssembly);
	}
});
