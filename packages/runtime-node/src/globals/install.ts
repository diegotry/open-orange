import { globalManifest } from "./manifest.js";
import { installAbortReasonDefaults } from "./abort.js";
import { installBufferPatches } from "./buffer.js";
import { installStreamWebCodecAliases } from "./codec-stream-globals.js";
import { globalImplementations } from "./implementations.js";
import { installGlobalScopeEvents } from "./global-scope.js";
import { installReadAtLeast } from "./identity-transform-stream.js";
import { intrinsics } from "./intrinsics.js";
import { installPerformanceEntryJson } from "./native.js";
import { installFileInspect, nodeWebGlobals } from "./node-web.js";
import { installStructuredClonePlacement } from "./structured-clone.js";
import { createUnimplementedGlobal } from "./unimplemented.js";

function valueForGlobal(name: string, target: object): unknown {
	if (name === "self") return target;
	if (Object.hasOwn(globalImplementations, name)) {
		return Reflect.get(globalImplementations, name);
	}
	// Keep a host global that Node already provides, such as the streams
	// queuing strategies, instead of shadowing it with a throwing placeholder.
	const hostValue: unknown = Reflect.get(target, name);
	return hostValue === undefined ? createUnimplementedGlobal(name) : hostValue;
}

// workerd defines its C++ globals on ServiceWorkerGlobalScope.prototype as
// enumerable data properties, not on the global itself. Orange moves the ones
// it implements to the prototype of its global. A target whose prototype is
// Object.prototype, such as the agentOS VM's global, keeps them as its own.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/url/api-surface.js#L284-L305
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/events/eventsource/api-surface.js#L240-L257
const prototypeGlobals = ["EventSource", "URL", "URLSearchParams"];

function installPrototypeGlobals(target: object): void {
	const prototype: unknown = Reflect.getPrototypeOf(target);
	if (typeof prototype !== "object" || prototype === null || prototype === Object.prototype) return;
	for (const name of prototypeGlobals) {
		const own = Object.getOwnPropertyDescriptor(target, name);
		if (own === undefined || own.configurable !== true || !("value" in own)) continue;
		if (!Reflect.defineProperty(prototype, name, {
			configurable: true,
			enumerable: true,
			value: own.value,
			writable: true,
		})) continue;
		Reflect.deleteProperty(target, name);
	}
}

// workerd converts a console timer label to a string once. Node.js's time(),
// timeLog(), and timeEnd() convert it twice, so the label's toString() runs
// twice. Converting it first leaves Node.js a string.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tests/console-label-conversion-test.js#L9-L36
let consoleLabelsInstalled = false;

function installConsoleLabelConversion(): void {
	if (consoleLabelsInstalled) return;
	consoleLabelsInstalled = true;
	for (const name of ["time", "timeLog", "timeEnd"]) {
		const method: unknown = Reflect.get(console, name);
		if (typeof method !== "function") continue;
		const wrapped = {
			[name](this: unknown, ...args: unknown[]): unknown {
				if (args.length > 0 && args[0] !== undefined) args[0] = `${args[0]}`;
				return Reflect.apply(method, this, args);
			},
		}[name];
		Reflect.defineProperty(console, name, {
			configurable: true,
			enumerable: true,
			value: wrapped,
			writable: true,
		});
	}
}

export function installCloudflareGlobals(target: object = globalThis): void {
	// Before any Worker code can replace the globals that intrinsics() reads.
	intrinsics();
	for (const entry of globalManifest) {
		// The agentOS VM locks a few globals. TextDecoder, TextEncoder, and
		// Buffer can only be assigned, and its WebSocket cannot be replaced.
		const existing = Object.getOwnPropertyDescriptor(target, entry.name);
		if (existing?.configurable === false) {
			if (existing.writable === true) Reflect.set(target, entry.name, valueForGlobal(entry.name, target));
			continue;
		}
		Object.defineProperty(target, entry.name, {
			configurable: true,
			enumerable: false,
			value: valueForGlobal(entry.name, target),
			writable: true,
		});
	}
	if (target === globalThis) {
		installAbortReasonDefaults();
		installGlobalScopeEvents();
		installReadAtLeast(nodeWebGlobals.ReadableStreamBYOBReader);
		installPerformanceEntryJson();
		installFileInspect();
		installBufferPatches();
		installStructuredClonePlacement(target);
		installPrototypeGlobals(target);
		installConsoleLabelConversion();
		installStreamWebCodecAliases();
	}
}

export async function installCloudflareGlobalsBeforeImport<Result>(
	importWorker: () => Promise<Result>,
	target: object = globalThis,
): Promise<Result> {
	installCloudflareGlobals(target);
	return importWorker();
}
