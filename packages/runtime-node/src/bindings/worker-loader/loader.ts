// `env.LOADER` for a `worker_loaders` binding. Dynamic Worker code is
// untrusted, so each one runs as a Node.js process in an agentOS VM, never on
// the host. It shares no globals, module state, or env with the parent
// Worker. Workers RPC between the processes uses Cap'n Web over framed stdio.

import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, posix, relative, resolve } from "node:path";
import type { Readable } from "node:stream";

import { Request, type RequestInfo, type RequestInit } from "../../globals/http.js";
import { URL } from "../../globals/url.js";
import { createStub, type CallOutcome, type Capability } from "../../rpc/loopback.js";
import { currentExecutionContext, onExecutionContextRelease, runOutsideExecutionContext } from "../../context.js";
import { bundlePaths, linkModules, type DynamicModule, type DynamicModuleType } from "./modules.js";
import {
	decodeLoaderReply,
	encodeLoaderValue,
	FramedRpcTransport,
	openLoaderSession,
	readFrames,
	RemoteCapability,
} from "./session.js";
import type { CapnWebStub } from "../durable-objects/rpc/capnweb.js";
import { errorMessage, isRecord } from "../unknown-values.js";
import { agentOsLimitCode, WorkerLoaderLimitError } from "./errors.js";
import {
	defaultMaxWebSocketBufferBytes,
	maxWebSocketBufferBytesCap,
	maxWebSocketBufferSetting,
	setMaxWebSocketBufferBytes,
	webSocketResponseClosed,
} from "./websocket.js";

export { WorkerLoaderLimitError };

export interface WorkerFile {
	content: string | Uint8Array;
	path: string;
	// The module that the file holds, for errors.
	module?: string;
}

// A running dynamic Worker process. Stdin and stdout carry the framed RPC
// stream.
export interface WorkerChild {
	readonly stdout: Readable;
	write(text: string): void;
	kill(): void;
	// `reason` reads like "code 1" or "signal SIGKILL".
	onExit(listener: (reason: string) => void): void;
}

// The agentOS VM that hosts one dynamic Worker.
export interface WorkerHost {
	readonly root: string;
	// Where the modules as written are, read-only. node:fs reads it as `/bundle`.
	readonly bundleRoot: string;
	// Where the dynamic Worker imports each runtime module from.
	readonly moduleRewrites: Readonly<Record<string, string>>;
	// Puts `files`, with paths relative to `bundleRoot`, in the bundle.
	writeBundle(files: readonly WorkerFile[]): Promise<void>;
	spawn(): Promise<WorkerChild>;
	// Runs once the dynamic Worker has loaded or failed to load.
	loaded(): void;
	// Disposes the VM. Runs when the process exits or fails to start.
	remove(): Promise<void>;
}

// A directory in the dynamic Worker's VM. With `hostPath`, it is that host directory, read-only.
// Without it, it is an empty writable directory that lives as long as the VM.
export interface WorkerMount {
	guestPath: string;
	hostPath?: string;
}

// Limits for the dynamic Worker's VM. An omitted `heapMb` keeps the agentOS default; an omitted
// `cpuTimeMs` means no lifetime CPU cap.
export interface WorkerVmLimits {
	// The V8 heap of the Worker's process.
	heapMb?: number;
	// The CPU time of the Worker's process over its whole life, not per request.
	cpuTimeMs?: number;
}

// Where dynamic Worker processes run. `network` is false for
// `globalOutbound: null` or a Fetcher, which never need direct network access.
export interface WorkerLoaderBackend {
	open(network: boolean, mounts: readonly WorkerMount[], vmLimits?: WorkerVmLimits): Promise<WorkerHost>;
}

export interface WorkerLoaderOptions {
	backend: WorkerLoaderBackend;
	pool: DynamicWorkerPool;
	// A mount's host directory must be in this directory.
	projectRoot: string;
	onDiagnostic(message: string): void;
}

// Orange's own files are under this guest path.
const reservedGuestRoot = "/open-orange";

// Mounts are an Orange extension to the Worker Loader code object, so a dynamic Worker can run a
// directory of files, such as a Next.js standalone build, with no module per file. Only the
// parent Worker's code callback sets them; the dynamic Worker cannot. A host directory must be in
// the project and is always read-only.
function normalizeMounts(value: unknown, projectRoot: string): WorkerMount[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new TypeError("Dynamic Worker mounts must be an array.");
	const root = realpathSync(projectRoot);
	const seen = new Set<string>();
	return value.map((entry: unknown): WorkerMount => {
		if (!isRecord(entry) || typeof entry.guestPath !== "string") {
			throw new TypeError("Each dynamic Worker mount must be an object with a guestPath string.");
		}
		const guestPath = posix.normalize(entry.guestPath);
		if (!posix.isAbsolute(guestPath) || guestPath === "/" || guestPath.endsWith("/")) {
			throw new TypeError(`Mount guestPath ${JSON.stringify(entry.guestPath)} must be an absolute path other than "/".`);
		}
		if (guestPath === reservedGuestRoot || guestPath.startsWith(`${reservedGuestRoot}/`)) {
			throw new TypeError(`Mount guestPath ${JSON.stringify(entry.guestPath)} is in ${reservedGuestRoot}, which OpenOrange reserves.`);
		}
		if (seen.has(guestPath)) throw new TypeError(`Two dynamic Worker mounts use guestPath ${guestPath}.`);
		seen.add(guestPath);
		if (entry.readOnly !== undefined && entry.readOnly !== (entry.hostPath !== undefined)) {
			throw new TypeError(
				`Mount ${guestPath}: a hostPath mount is always read-only, and a mount without hostPath is always writable.`,
			);
		}
		if (entry.hostPath === undefined) return { guestPath };
		if (typeof entry.hostPath !== "string") throw new TypeError(`Mount ${guestPath}: hostPath must be a string.`);
		let hostPath: string;
		try {
			hostPath = realpathSync(resolve(root, entry.hostPath));
		} catch (error: unknown) {
			throw new TypeError(`Mount ${guestPath}: cannot read hostPath ${JSON.stringify(entry.hostPath)}: ${errorMessage(error)}`);
		}
		const inside = relative(root, hostPath);
		if (inside.startsWith("..") || isAbsolute(inside)) {
			throw new TypeError(
				`Mount ${guestPath}: hostPath ${JSON.stringify(entry.hostPath)} is outside the project directory ${root}.`,
			);
		}
		if (!statSync(hostPath).isDirectory()) {
			throw new TypeError(`Mount ${guestPath}: hostPath ${JSON.stringify(entry.hostPath)} is not a directory.`);
		}
		return { guestPath, hostPath };
	});
}

// `vmLimits` is an Orange extension to the Worker Loader code object, like `mounts`, so a parent can
// give a dynamic Worker that runs a build tool, such as a Next.js dev server, more heap and CPU time.
// Cloudflare's own `limits` (cpuMs, subRequests) are per request and are not this. Each member is
// bounded by a runtime setting, so a code callback cannot take more than the host allows.
function normalizeVmLimits(value: unknown, caps: VmLimitCaps): WorkerVmLimits | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) throw new TypeError("Dynamic Worker vmLimits must be an object.");
	const member = (name: "heapMb" | "cpuTimeMs", cap: number, setting: string): number | undefined => {
		const raw = value[name];
		if (raw === undefined) return undefined;
		if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
			throw new TypeError(`Dynamic Worker vmLimits.${name} must be a positive integer. Got: ${JSON.stringify(raw)}`);
		}
		if (raw > cap) {
			throw new WorkerLoaderLimitError(
				`Dynamic Worker vmLimits.${name} is ${raw}, above the runtime cap of ${cap}. Set ${setting} to raise the cap.`,
			);
		}
		return raw;
	};
	for (const name of Object.keys(value)) {
		if (name !== "heapMb" && name !== "cpuTimeMs") {
			throw new TypeError(`Dynamic Worker vmLimits has an unknown member ${JSON.stringify(name)}. Use heapMb or cpuTimeMs.`);
		}
	}
	const heapMb = member("heapMb", caps.maxVmHeapMb, maxVmHeapSetting);
	const cpuTimeMs = member("cpuTimeMs", caps.maxVmCpuTimeMs, maxVmCpuTimeSetting);
	return { ...(heapMb === undefined ? {} : { heapMb }), ...(cpuTimeMs === undefined ? {} : { cpuTimeMs }) };
}

// Workerd caps a Dynamic Worker's code at 64 MiB and its env at 1 MiB. Those are Cloudflare quotas,
// which Orange does not copy.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/worker-loader.c%2B%2B#L14-L22

const NativeWasmModule: Function = Reflect.get(Reflect.get(globalThis, "WebAssembly"), "Module");

const moduleKeys = ["js", "cjs", "text", "data", "json", "py", "wasm"] as const;

function pythonUnsupported(): TypeError {
	return new TypeError(
		"OpenOrange does not support Python dynamic Workers. Load JavaScript modules instead.",
	);
}

function copyBytes(value: unknown, name: string): Uint8Array {
	if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
	}
	if (value instanceof NativeWasmModule) {
		throw new TypeError(
			`OpenOrange cannot send the compiled WebAssembly.Module "${name}" to a dynamic Worker process. Pass its bytes as { wasm: ArrayBuffer } instead.`,
		);
	}
	throw new TypeError(`Module "${name}" must contain an ArrayBuffer or ArrayBufferView.`);
}

// Mirrors workerd's extractSource(): a string module's type comes from its
// name, and an object module names its type with exactly one key.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/worker-loader.c%2B%2B#L227-L368
function normalizeModules(mainModule: string, modules: unknown): DynamicModule[] {
	if (!isRecord(modules)) throw new TypeError("Dynamic Worker code must have a modules object.");
	const entries = Object.entries(modules);
	if (entries.length === 0) {
		throw new TypeError("Dynamic Worker code must contain at least one module.");
	}
	const pythonMain = mainModule.endsWith(".py");
	const result: DynamicModule[] = [];
	let totalSize = 0;
	const add = (name: string, type: DynamicModuleType, content: string | Uint8Array): void => {
		totalSize += typeof content === "string" ? Buffer.byteLength(content) : content.byteLength;
		result.push({ content, name, type });
	};
	for (const [name, value] of entries) {
		const normalized = posix.normalize(name);
		if (normalized.startsWith("../") || normalized === ".." || normalized.startsWith("/")) {
			throw new TypeError(`Module name ${JSON.stringify(name)} is outside the Worker bundle.`);
		}
		if (typeof value === "string") {
			if (name.endsWith(".py")) {
				if (!pythonMain) {
					throw new TypeError(
						`Module "${name}" is a Python module, but the main module isn't a Python module.`,
					);
				}
				throw pythonUnsupported();
			}
			if (name.endsWith(".js")) {
				add(name, "esm", value);
				continue;
			}
			const generic = `Module name must end with '.js' or '.py' (or the content must be an object indicating the type explicitly). Got: ${name}`;
			if (name.endsWith(".ts") || name.endsWith(".tsx") || name.endsWith(".jsx")) {
				throw new TypeError(
					`${generic}. If you're trying to load TypeScript, bundle it first with '@cloudflare/worker-bundler' and pass the generated JavaScript modules.`,
				);
			}
			throw new TypeError(generic);
		}
		if (value instanceof NativeWasmModule) {
			copyBytes(value, name);
		}
		if (!isRecord(value)) {
			throw new TypeError(`Module "${name}" must be a string or a module object.`);
		}
		const present = moduleKeys.filter((key) => value[key] !== undefined);
		if (present.length !== 1) {
			throw new TypeError(
				`Each module must contain exactly one of 'js', 'cjs', 'text', 'data', 'json', 'py', or 'wasm'. Module '${name}' contained ${present.length} properties.`,
			);
		}
		const key = present[0];
		const content = value[key ?? "js"];
		switch (key) {
			case "js":
			case "cjs":
			case "text":
				if (typeof content !== "string") {
					throw new TypeError(`Module "${name}" property '${key}' must be a string.`);
				}
				add(name, key === "js" ? "esm" : key, content);
				break;
			case "json":
				add(name, "json", JSON.stringify(content));
				break;
			case "data":
				add(name, "data", copyBytes(content, name));
				break;
			case "wasm":
				add(name, "wasm", copyBytes(content, name));
				break;
			case "py":
				if (!pythonMain) {
					throw new TypeError(
						`Module "${name}" is a Python module, but the main module isn't a Python module.`,
					);
				}
				throw pythonUnsupported();
			case undefined:
				throw new TypeError(`Module "${name}" is empty.`);
		}
	}
	if (pythonMain) throw pythonUnsupported();
	if (!result.some((module) => module.name === mainModule)) {
		throw new TypeError(`Main module "${mainModule}" is not in the modules object.`);
	}
	return result;
}

interface PreparedCode {
	env: unknown;
	mainModule: string;
	modules: DynamicModule[];
	mounts: WorkerMount[];
	outbound: unknown;
	vmLimits: WorkerVmLimits | undefined;
	// Overrides the runtime idle timeout for this Worker, when set.
	idleTimeoutMs: number | undefined;
}

function prepareCode(code: unknown, projectRoot: string, caps: VmLimitCaps): PreparedCode {
	if (!isRecord(code)) throw new TypeError("Dynamic Worker code must be an object.");
	if (typeof code.compatibilityDate !== "string") {
		throw new TypeError("Dynamic Worker code must have a compatibilityDate string.");
	}
	if (typeof code.mainModule !== "string") {
		throw new TypeError("Dynamic Worker code must have a mainModule string.");
	}
	const modules = normalizeModules(code.mainModule, code.modules);
	const mounts = normalizeMounts(code.mounts, projectRoot);
	const vmLimits = normalizeVmLimits(code.vmLimits, caps);
	const env = code.env ?? {};
	if (!isRecord(env)) throw new TypeError("Dynamic Worker env must be an object.");
	let outbound: unknown;
	if (code.globalOutbound === undefined) outbound = "network";
	else if (code.globalOutbound === null) outbound = "blocked";
	else outbound = code.globalOutbound;
	return { env, idleTimeoutMs: normalizeIdleTimeout(code.idleTimeoutMs), mainModule: code.mainModule, modules, mounts, outbound, vmLimits };
}

// `idleTimeoutMs` is an Orange extension to the code object, so a Worker that keeps state between
// requests, such as a dev server, outlives the runtime idle timeout. An idle Worker still gives up
// its slot when a new Worker needs one, so a long timeout never raises the Worker limit.
function normalizeIdleTimeout(value: unknown): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maxTimerDelayMs) {
		throw new TypeError(
			`Dynamic Worker idleTimeoutMs must be an integer from 1 to ${maxTimerDelayMs}. Got: ${JSON.stringify(value)}`,
		);
	}
	return value;
}

interface LoaderSession {
	main: CapnWebStub;
	stats(): { exports: number; imports: number };
}

export const maxWorkersSetting = "ORANGE_WORKER_LOADER_MAX_WORKERS";
export const idleTimeoutSetting = "ORANGE_WORKER_LOADER_IDLE_TIMEOUT_MS";
export const maxVmHeapSetting = "ORANGE_WORKER_LOADER_MAX_VM_HEAP_MB";
export const maxVmCpuTimeSetting = "ORANGE_WORKER_LOADER_MAX_VM_CPU_TIME_MS";
// agentOS's own default ceiling of live guest processes (`runtime.executor.maxActiveVms`). Host
// memory runs out before this, so it bounds a runaway app, not normal load.
const defaultMaxWorkers = 4_096;
const defaultIdleTimeoutMs = 30_000;
// The largest `vmLimits` a code callback may ask for, unless the runtime settings raise them.
const defaultMaxVmHeapMb = 4_096;
const defaultMaxVmCpuTimeMs = 30 * 60_000;
const maxVmHeapMb = 65_536;

interface VmLimitCaps {
	maxVmCpuTimeMs: number;
	maxVmHeapMb: number;
}

interface DynamicWorkerLimits {
	idleTimeoutMs: number;
	maxWorkers: number;
	// The bytes one WebSocket to a dynamic Worker may hold for a peer that has not taken them.
	maxWebSocketBufferBytes?: number;
	vmLimitCaps?: VmLimitCaps;
}
const warnRatio = 0.8;

// Node.js runs a setTimeout() delay above this after 1 ms.
const maxTimerDelayMs = 2_147_483_647;

function positiveIntegerSetting(
	settings: Readonly<Record<string, string | undefined>>,
	name: string,
	fallback: number,
	max: number,
): number {
	const raw = settings[name];
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 1 || value > max) {
		throw new RangeError(`${name} must be an integer from 1 to ${max}. Got: ${JSON.stringify(raw)}`);
	}
	return value;
}

// Bounds the dynamic Workers that run at once across every Worker Loader binding of the runtime.
// Each one is an agentOS VM and a Node.js process. At the limit, a new Worker stops the least
// recently used idle one. A Worker with a call in flight is never stopped: with none idle, the new
// Worker is refused with a retryable error, and agentOS's own limits refuse the same way.
export class DynamicWorkerPool {
	readonly idleTimeoutMs: number;
	readonly maxWorkers: number;
	readonly maxWebSocketBufferBytes: number;
	readonly vmLimitCaps: VmLimitCaps;
	// Least recently used first.
	readonly #live = new Set<DynamicWorker>();
	readonly #warn: (message: string) => void;
	#warned = false;

	constructor(limits: DynamicWorkerLimits, warn: (message: string) => void) {
		this.idleTimeoutMs = limits.idleTimeoutMs;
		this.maxWorkers = limits.maxWorkers;
		this.maxWebSocketBufferBytes = limits.maxWebSocketBufferBytes ?? defaultMaxWebSocketBufferBytes;
		// The parent's end of every dynamic Worker WebSocket. Each Worker gets the value at start.
		setMaxWebSocketBufferBytes(this.maxWebSocketBufferBytes);
		this.vmLimitCaps = limits.vmLimitCaps ?? { maxVmCpuTimeMs: defaultMaxVmCpuTimeMs, maxVmHeapMb: defaultMaxVmHeapMb };
		this.#warn = warn;
	}

	static fromSettings(
		settings: Readonly<Record<string, string | undefined>>,
		warn: (message: string) => void,
	): DynamicWorkerPool {
		return new DynamicWorkerPool(
			{
				idleTimeoutMs: positiveIntegerSetting(settings, idleTimeoutSetting, defaultIdleTimeoutMs, maxTimerDelayMs),
				maxWorkers: positiveIntegerSetting(settings, maxWorkersSetting, defaultMaxWorkers, Number.MAX_SAFE_INTEGER),
				maxWebSocketBufferBytes: positiveIntegerSetting(
					settings,
					maxWebSocketBufferSetting,
					defaultMaxWebSocketBufferBytes,
					maxWebSocketBufferBytesCap,
				),
				vmLimitCaps: {
					maxVmCpuTimeMs: positiveIntegerSetting(settings, maxVmCpuTimeSetting, defaultMaxVmCpuTimeMs, maxTimerDelayMs),
					maxVmHeapMb: positiveIntegerSetting(settings, maxVmHeapSetting, defaultMaxVmHeapMb, maxVmHeapMb),
				},
			},
			warn,
		);
	}

	admit(worker: DynamicWorker): void {
		if (this.#live.size >= this.maxWorkers) {
			let evicted = false;
			for (const candidate of this.#live) {
				if (!candidate.idle) continue;
				candidate.evict();
				evicted = true;
				break;
			}
			if (!evicted) {
				throw new WorkerLoaderLimitError(
					`OpenOrange cannot start another dynamic Worker: ${this.#live.size} are running, none is idle, and the limit is ${this.maxWorkers}. Raise ${maxWorkersSetting} or let calls finish first.`,
					"max_workers",
				);
			}
		}
		this.#live.add(worker);
		if (!this.#warned && this.#live.size >= Math.ceil(this.maxWorkers * warnRatio)) {
			this.#warned = true;
			this.#warn(
				`${this.#live.size} of ${this.maxWorkers} dynamic Workers are running. At the limit, a new one stops the least recently used idle one, or fails with WorkerLoaderLimitError if none is idle. Raise ${maxWorkersSetting} to allow more.`,
			);
		}
	}

	touch(worker: DynamicWorker): void {
		if (this.#live.delete(worker)) this.#live.add(worker);
	}

	remove(worker: DynamicWorker): void {
		this.#live.delete(worker);
		if (this.#live.size < Math.ceil(this.maxWorkers * warnRatio)) this.#warned = false;
	}
}

// One loaded dynamic Worker: workerd's WorkerStubImpl. The process starts as
// soon as the Worker is requested, and calls wait for it.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/server/server.c%2B%2B#L5225-L5276
//
// It stops when it has been idle for the pool's idle timeout, when the pool needs its slot, or,
// for an unnamed Worker, when no stub references it. Idle means no call is in flight, the parent
// holds no result stub or stream from it, no body or stream flows between the two in either
// direction, no WebSocket between the two is open, and no call from the Worker to the parent is
// in flight. A stub that is still held
// loads the Worker again on its next call.
class DynamicWorker {
	readonly #getCode: () => Promise<PreparedCode>;
	readonly #label: string;
	readonly #onExit: () => void;
	readonly #options: WorkerLoaderOptions;
	#running: Promise<LoaderSession> | undefined;
	#abortReason: string | undefined;
	#child: WorkerChild | undefined;
	// Imports the parent holds for live entrypoint stubs. Those do not keep the Worker busy.
	#entrypointImports = 0;
	// Exports the parent holds once the Worker has started: its main object and the env and
	// outbound capabilities. Any more is a stream the Worker sends, such as a response body
	// (Cap'n Web exports the pipe on the receiving side), or a call from the Worker to the parent.
	#baseExports = 0;
	#evicted = false;
	#exited = false;
	#idleCheck = false;
	#idleTimer: NodeJS.Timeout | undefined;
	#inFlight = 0;
	#lastUsed = 0;
	#idleTimeoutMs: number;
	#orphaned = false;
	// The session's main stub once `start` is sent. Entrypoint calls pipeline behind `start`, so a
	// new Worker's first call reaches its process together with `start` instead of after its reply.
	readonly #sent = Promise.withResolvers<CapnWebStub>();
	#session: LoaderSession | undefined;
	#terminated = false;

	constructor(
		label: string,
		getCode: () => Promise<PreparedCode>,
		options: WorkerLoaderOptions,
		onExit: () => void,
	) {
		this.#getCode = getCode;
		this.#idleTimeoutMs = options.pool.idleTimeoutMs;
		this.#label = label;
		this.#onExit = onExit;
		this.#options = options;
		this.#sent.promise.catch(() => undefined);
	}

	start(): void {
		this.#running = this.#start();
		this.#running.catch(() => undefined);
	}

	// Settles when the process has loaded the Worker or failed to.
	get ready(): Promise<unknown> {
		return this.#running ?? Promise.resolve();
	}

	// Stopped by the pool, so a held stub may load the Worker again.
	get evicted(): boolean {
		return this.#evicted;
	}

	get idle(): boolean {
		if (this.#session === undefined || this.#exited || this.#inFlight > 0) return false;
		const { exports, imports } = this.#session.stats();
		// The session's main stub is one import.
		return imports - 1 - this.#entrypointImports <= 0 && exports <= this.#baseExports;
	}

	async #start(): Promise<LoaderSession> {
		let host: WorkerHost | undefined;
		try {
			const prepared = await this.#getCode();
			this.#idleTimeoutMs = prepared.idleTimeoutMs ?? this.#options.pool.idleTimeoutMs;
			host = await this.#options.backend.open(prepared.outbound === "network", prepared.mounts, prepared.vmLimits);
			const { bundleRoot } = host;
			// Linked modules go through the bundle mount too. Writing them into the VM costs one
			// sidecar file write each, which took 18 s for 1,310 data-module wrappers.
			// node_modules lets agentOS resolve a computed import() of a module name. See `packageFiles`.
			const linkedDirectory = ".open-orange-linked/node_modules";
			const moduleRoot = posix.join(bundleRoot, linkedDirectory);
			const paths = bundlePaths(prepared.modules);
			await host.writeBundle(
				prepared.modules.map((module) => ({
					content: module.content,
					module: module.name,
					path: paths.get(module.name)!,
				})),
			);
			const linked = await linkModules(prepared.modules, prepared.mainModule, host.moduleRewrites, bundleRoot);
			await host.writeBundle(
				[...linked.files].map(([file, source]) => ({
					content: source,
					module: linked.moduleNames[file],
					path: posix.join(linkedDirectory, file),
				})),
			);
			const moduleRewrites = host.moduleRewrites;
			// The env and outbound stubs belong to the loaded Worker, as on workerd, so they are
			// wrapped outside the event that started it. A stub wrapped inside it would be disposed
			// when that event ends, and every later call through it would fail.
			const envelope = runOutsideExecutionContext(() => encodeLoaderValue({
				bundleRoot,
				env: prepared.env,
				mainFile: linked.mainFile,
				maxWebSocketBufferBytes: this.#options.pool.maxWebSocketBufferBytes,
				moduleNames: linked.moduleNames,
				moduleRewrites,
				moduleRoot,
				outbound: prepared.outbound,
			}));
			const child = await host.spawn();
			this.#child = child;
			if (this.#terminated) child.kill();
			const frames = readFrames(child.stdout, (line) => process.stdout.write(`${line}\n`));
			frames.on("message", (message: unknown) => {
				this.#checkIdle();
				if (typeof message !== "object" || message === null) return;
				const stdout: unknown = Reflect.get(message, "openOrangeWorkerLoaderStdout");
				if (typeof stdout === "string") process.stdout.write(stdout);
				const abortReason: unknown = Reflect.get(message, "openOrangeWorkerLoaderAbort");
				if (typeof abortReason === "string") this.#abortReason = abortReason;
				const diagnostic: unknown = Reflect.get(message, "openOrangeWorkerLoaderDiagnostic");
				if (typeof diagnostic === "string") {
					this.#options.onDiagnostic(`Dynamic Worker ${this.#label}: ${diagnostic}`);
				}
			});
			const transport = new FramedRpcTransport(frames, (message) => {
				this.#checkIdle();
				child.write(`${JSON.stringify(message)}\n`);
			});
			const session = openLoaderSession(transport);
			const removeHost = host;
			child.onExit((reason) => {
				this.#exited = true;
				clearTimeout(this.#idleTimer);
				transport.fail(this.#exitError(reason));
				this.#options.pool.remove(this);
				this.#onExit();
				void removeHost.remove();
			});
			const started = session.main.start(envelope);
			// The envelope's capabilities are exported once `start` is sent, before any other call.
			this.#baseExports = session.stats().exports;
			this.#sent.resolve(session.main);
			const reply = await started;
			if (reply !== undefined && reply !== null) decodeLoaderReply(reply);
			this.#session = session;
			this.#lastUsed = performance.now();
			this.#armIdleTimer(this.#idleTimeoutMs);
			this.#checkIdle();
			return session;
		} catch (error: unknown) {
			this.#sent.reject(error);
			this.terminate();
			// A running child frees the slot when it exits. Without one, nothing else frees it.
			if (this.#child === undefined) {
				this.#exited = true;
				this.#options.pool.remove(this);
				this.#onExit();
				await host?.remove().catch((removeError: unknown) => {
					this.#options.onDiagnostic(
						`Dynamic Worker ${this.#label} failed to start, and its VM failed to stop: ${errorMessage(removeError)}`,
					);
				});
			}
			throw error;
		} finally {
			host?.loaded();
		}
	}

	// A message in either direction can end the last call or stream, which leaves the Worker
	// idle. Only a Worker that no stub holds any more needs to know at once, so the check runs
	// only then, at most once per turn of the event loop.
	#checkIdle(): void {
		if (this.#idleCheck || !this.#orphaned) return;
		this.#idleCheck = true;
		setImmediate(() => {
			this.#idleCheck = false;
			if (this.#orphaned && this.idle) this.evict();
		});
	}

	// Like workerd, an isolate that abortIsolate() ended fails its calls with an internal error,
	// and the reason goes only to the log under the same reference.
	#exitError(reason: string): Error {
		// agentOS can refuse a new process for one of its limits after spawn() returns, as its exit.
		// Before the Worker has started, that is a refusal to retry, not a crash.
		const limit = this.#session === undefined ? agentOsLimitCode(reason) : undefined;
		if (limit !== undefined) {
			return new WorkerLoaderLimitError(
				`OpenOrange cannot start the process for dynamic Worker ${this.#label} now: ${reason}. Retry later.`,
				limit,
			);
		}
		if (this.#abortReason === undefined) {
			return new Error(`Dynamic Worker ${this.#label} exited unexpectedly (${reason}).`);
		}
		const reference = randomUUID();
		this.#options.onDiagnostic(
			`Dynamic Worker ${this.#label} called abortIsolate(${JSON.stringify(this.#abortReason)}); reference = ${reference}`,
		);
		return new Error(`internal error; reference = ${reference}`);
	}

	#armIdleTimer(delayMs: number): void {
		clearTimeout(this.#idleTimer);
		this.#idleTimer = setTimeout(() => {
			const quietMs = performance.now() - this.#lastUsed;
			const idleTimeoutMs = this.#idleTimeoutMs;
			if (quietMs < idleTimeoutMs) this.#armIdleTimer(idleTimeoutMs - quietMs);
			else if (this.idle) this.evict();
			// A held result stub or stream keeps the Worker; look again later.
			else this.#armIdleTimer(idleTimeoutMs);
		}, delayMs);
		this.#idleTimer.unref();
	}

	// Counts `call` as in flight until it settles.
	track<T>(call: Promise<T>): Promise<T> {
		this.#inFlight += 1;
		this.#options.pool.touch(this);
		const settle = (): void => {
			this.#inFlight -= 1;
			this.#lastUsed = performance.now();
			if (this.#orphaned && this.idle) this.evict();
		};
		void call.then(settle, settle);
		return call;
	}

	// No stub references this unnamed Worker any more, so it stops once idle.
	release(): void {
		this.#orphaned = true;
		if (this.idle) this.evict();
	}

	// A stub references this unnamed Worker again.
	retain(): void {
		this.#orphaned = false;
	}

	evict(): void {
		if (this.#evicted || this.#exited) return;
		this.#evicted = true;
		clearTimeout(this.#idleTimer);
		this.#options.pool.remove(this);
		this.#onExit();
		this.terminate();
	}

	// A capability for `getEntrypoint(name, { props })`.
	entrypoint(name: string | undefined, props: unknown): Promise<RemoteCapability> {
		const running = this.#running;
		if (running === undefined) return Promise.reject(new Error("Dynamic Worker is not started"));
		const propsEnvelope = props === undefined ? undefined : encodeLoaderValue(props);
		const remote = this.#sent.promise.then((main) => {
			// A promise for the entrypoint, so calls on it pipeline too. The process resolves it once
			// the Worker has loaded. A call settles only after `start` does, so a Worker that fails to
			// load fails its calls with the startup error.
			const stub: object = main.entrypoint(name, propsEnvelope);
			this.#entrypointImports += 1;
			return new RemoteCapability(stub, running);
		});
		remote.catch(() => undefined);
		return remote;
	}

	// Releases an entrypoint stub that `entrypoint()` made.
	dropEntrypoint(remote: Promise<RemoteCapability>): void {
		remote.then(
			(capability) => {
				capability.dispose();
				this.#entrypointImports -= 1;
				if (this.#orphaned && this.idle) this.evict();
			},
			() => undefined,
		);
	}

	terminate(): void {
		this.#terminated = true;
		if (this.#child !== undefined && !this.#exited) this.#child.kill();
	}
}

// Returns the live Worker for a stub, loading it again if the pool stopped it.
type AcquireWorker = () => DynamicWorker;

// Runs a callback after the object it was registered with is collected.
const collected = new FinalizationRegistry<() => void>((onCollected) => onCollected());

interface BoundEntrypoint {
	remote: Promise<RemoteCapability>;
	worker: DynamicWorker;
}

// Forwards calls to an entrypoint of the live Worker. Each call fails with the
// startup error if the Worker cannot load.
class LazyCapability implements Capability {
	readonly #acquire: AcquireWorker;
	// Shared with the cleanup callback, which must not reference this object.
	readonly #cell: { bound: BoundEntrypoint };
	readonly #name: string | undefined;
	readonly #props: unknown;

	constructor(acquire: AcquireWorker, name: string | undefined, props: unknown) {
		this.#acquire = acquire;
		this.#name = name;
		this.#props = props;
		const worker = acquire();
		const cell = { bound: { remote: worker.entrypoint(name, props), worker } };
		this.#cell = cell;
		collected.register(this, () => cell.bound.worker.dropEntrypoint(cell.bound.remote));
	}

	#current(): BoundEntrypoint {
		const bound = this.#cell.bound;
		if (!bound.worker.evicted) return bound;
		bound.worker.dropEntrypoint(bound.remote);
		const worker = this.#acquire();
		this.#cell.bound = { remote: worker.entrypoint(this.#name, this.#props), worker };
		return this.#cell.bound;
	}

	call(path: readonly string[], args: readonly unknown[] | undefined): CallOutcome {
		let bound: BoundEntrypoint;
		try {
			bound = this.#current();
		} catch (error: unknown) {
			const failed = Promise.reject(error);
			failed.catch(() => undefined);
			return { pipeline: failed, value: failed };
		}
		const outcome = bound.remote.then((capability) => capability.call(path, args));
		const value = bound.worker.track(outcome.then((result) => result.value));
		const pipeline = outcome.then((result) => result.pipeline);
		// An open WebSocket is a call in flight, so the idle timeout starts when it closes.
		value.then(
			(result) => {
				const closed = webSocketResponseClosed(result);
				if (closed !== undefined) void bound.worker.track(closed);
			},
			() => undefined,
		);
		pipeline.catch(() => undefined);
		return { pipeline, value };
	}

	dup(): Capability {
		return this;
	}

	dispose(): void {}
}

function notSupported(message: string): Error {
	const error = new Error(message);
	error.name = "NotSupportedError";
	return error;
}

// A Fetcher for a dynamic Worker entrypoint: fetch() sends a Request and
// every other name is an RPC method.
function createEntrypointStub(capability: Capability): object {
	const root = createStub(capability);
	// As on workerd, the stub is an object, not a function, and has every method name except
	// `then`, so code that checks `"method" in stub` before a call finds it.
	return new Proxy(Object.create(null) as object, {
		get(_target, property): unknown {
			if (property === "fetch") {
				return (input: RequestInfo | URL, init?: RequestInit): Promise<unknown> => {
					try {
						const request = new Request(input, init);
						return Promise.resolve(capability.call(["fetch"], [request]).value);
					} catch (error: unknown) {
						return Promise.reject(error);
					}
				};
			}
			if (property === "connect") {
				return (): never => {
					throw notSupported(
						"OpenOrange does not support connect() on a dynamic Worker entrypoint. Use fetch() or RPC methods instead.",
					);
				};
			}
			return Reflect.get(root, property, root);
		},
		getPrototypeOf(): object | null {
			return Reflect.getPrototypeOf(root);
		},
		has(_target, property): boolean {
			return typeof property === "string" ? property !== "then" : Reflect.has(root, property);
		},
		set(): boolean {
			return false;
		},
	});
}

// How stubs reach one dynamic Worker. `hold` counts a stub that references it.
interface WorkerHandle {
	acquire: AcquireWorker;
	hold(stub: object): void;
}

export class WorkerStub {
	readonly #handle: WorkerHandle;

	constructor(handle: WorkerHandle) {
		this.#handle = handle;
		// The Worker starts loading at once, and a full pool throws here.
		handle.acquire();
		handle.hold(this);
	}

	getEntrypoint(name?: string | null, options?: { props?: unknown }): object {
		const entrypoint = name === undefined || name === null || name === "default" ? undefined : name;
		const capability = new LazyCapability(this.#handle.acquire, entrypoint, options?.props);
		this.#handle.hold(capability);
		return createEntrypointStub(capability);
	}

	getDurableObjectClass(): never {
		throw notSupported(
			"OpenOrange does not support getDurableObjectClass() on dynamic Workers yet. Keep Durable Object state in the parent Worker and call the dynamic Worker through getEntrypoint().",
		);
	}
}

// Like workerd, an unnamed Worker lives while a stub or entrypoint references it. Workerd
// refcounts it; Orange counts the stubs that are still held.
// https://github.com/cloudflare/workerd/blob/80c80a712532b012cbeaef4d08ff6ab15407e960/src/workerd/server/server.c%2B%2B#L4840-L4877
// Workerd adds each stub to the IoContext of the event that made it, so the stub drops when that
// event ends. Orange drops it then too, or when the garbage collector collects it, whichever is
// first. A stub made outside an event drops only when collected.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/worker-loader.c%2B%2B#L98
class UnnamedWorkerHandle implements WorkerHandle {
	readonly #create: () => DynamicWorker;
	#current: DynamicWorker | undefined;
	#holders = 0;

	constructor(create: () => DynamicWorker) {
		this.#create = create;
	}

	acquire = (): DynamicWorker => {
		if (this.#current === undefined || this.#current.evicted) {
			this.#current = this.#create();
			// A stub kept past the event that made it no longer holds the Worker, so the Worker it
			// loads again is held only by the event that called it.
			const context = currentExecutionContext();
			if (this.#holders === 0 && context !== undefined) onExecutionContextRelease(context, this.#holder());
		}
		return this.#current;
	};

	hold(stub: object): void {
		const drop = this.#holder();
		const forget = onExecutionContextRelease(currentExecutionContext(), drop);
		collected.register(stub, () => {
			forget();
			drop();
		});
	}

	// Counts one holder, and returns the function that drops it once.
	#holder(): () => void {
		this.#holders += 1;
		if (this.#holders === 1) this.#current?.retain();
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			this.#holders -= 1;
			if (this.#holders === 0) this.#current?.release();
		};
	}
}

// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/worker-loader.c%2B%2B#L79-L135
export class WorkerLoader {
	// Workerd keeps one isolate per name in each loader binding, and an unnamed
	// get() or load() always starts a new one.
	// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/server/server.c%2B%2B#L5120-L5160
	readonly #named = new Map<string, DynamicWorker>();
	readonly #all = new Set<DynamicWorker>();
	readonly #options: WorkerLoaderOptions;

	constructor(options: WorkerLoaderOptions) {
		this.#options = options;
	}

	get(name: string | null | undefined, getCode: () => unknown): WorkerStub {
		if (typeof getCode !== "function") {
			throw new TypeError("WorkerLoader.get() requires a code callback.");
		}
		const prepare = async (): Promise<PreparedCode> => prepareCode(await getCode(), this.#options.projectRoot, this.#options.pool.vmLimitCaps);
		if (name === null || name === undefined) {
			return new WorkerStub(new UnnamedWorkerHandle(() => this.#create("(anonymous)", prepare, () => undefined)));
		}
		const key = String(name);
		// A stub loads its name again with its own callback after the pool stopped the Worker, as
		// Cloudflare may call `getCode` again for a name at any time.
		return new WorkerStub({ acquire: () => this.#namedWorker(key, prepare), hold: () => undefined });
	}

	#namedWorker(key: string, prepare: () => Promise<PreparedCode>): DynamicWorker {
		const existing = this.#named.get(key);
		if (existing !== undefined && !existing.evicted) return existing;
		const worker: DynamicWorker = this.#create(key, prepare, () => {
			if (this.#named.get(key) === worker) this.#named.delete(key);
		});
		this.#named.set(key, worker);
		// Orange forgets a Worker that failed to load, so the next get()
		// with this name calls its code callback again.
		worker.ready.catch(() => {
			if (this.#named.get(key) === worker) this.#named.delete(key);
		});
		return worker;
	}

	// Like workerd, load() copies the code before it returns, so later changes
	// to the caller's buffers do not reach the Worker, and invalid code throws here.
	load(code: unknown): WorkerStub {
		const prepared = prepareCode(code, this.#options.projectRoot, this.#options.pool.vmLimitCaps);
		return new WorkerStub(
			new UnnamedWorkerHandle(() => this.#create("(anonymous)", async () => prepared, () => undefined)),
		);
	}

	#create(
		label: string,
		getCode: () => Promise<PreparedCode>,
		onExit: () => void,
	): DynamicWorker {
		const worker: DynamicWorker = new DynamicWorker(
			JSON.stringify(label),
			getCode,
			this.#options,
			() => {
				this.#all.delete(worker);
				onExit();
			},
		);
		this.#options.pool.admit(worker);
		this.#all.add(worker);
		worker.start();
		return worker;
	}

	// Stops every dynamic Worker process. The runtime calls this on shutdown.
	close(): void {
		for (const worker of this.#all) worker.terminate();
	}
}

// The agentOS build of the child and its runtime modules. See
// `buildWorkerLoaderVmBundle`.
export function workerLoaderVmBundlePath(runnerUrl: string): string {
	for (const relative of ["./worker-loader-vm/", "../../../dist/runtime/worker-loader-vm/"]) {
		const candidate = new globalThis.URL(relative, runnerUrl);
		if (existsSync(new globalThis.URL("manifest.json", candidate))) return candidate.pathname;
	}
	throw new Error(
		"OpenOrange cannot find the agentOS Worker Loader bundle. Run `pnpm build`.",
	);
}
