// Workers RPC between Orange processes, such as the Workers of an `orange dev`
// session. Each side keeps the loopback RPC objects of ./loopback.ts, so stubs,
// promises, pipelining, disposal, and errors behave as they do inside one
// process. Only capabilities cross the process boundary: a stub travels as a
// Cap'n Web reference to a `CapabilityPort`, and a call on it runs the far
// side's capability with the loopback lookup rules.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/worker-rpc.h#L6-L15

import { currentExecutionContext, onExecutionContextRelease, type ExecutionContext } from "../context.js";
import {
	decodeRpcValue,
	encodeRpcValue,
	type RpcValueEnvelope,
} from "../bindings/durable-objects/rpc/codec.js";
import { DurableObjectRpcTarget } from "../bindings/durable-objects/rpc/target.js";
import { AbortController, AbortSignal, ReadableStream, WritableStream } from "../globals/native.js";
import { waitForOutputGate } from "../internal/output-gate.js";
import { abortWriter, closeWriter, readerOf, writerOf, writeTo } from "../internal/stream-methods.js";
import {
	adoptReceivedStream,
	cloneArgumentsForTransport,
	createStub,
	disposedStubError,
	disposeValue,
	failedOutcome,
	isLoopbackStub,
	pipelineCapability,
	transferError,
	transportCapability,
	type CallOutcome,
	type Capability,
} from "./loopback.js";

// What the far side's `call()` returns. A value that holds capabilities comes
// with a holder that keeps the far side's copy, and the event that made it,
// alive until the caller releases the result.
interface Reply {
	readonly error?: RpcValueEnvelope;
	readonly holder?: object;
	readonly value?: RpcValueEnvelope;
}

function isObjectLike(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

function settle<Value>(promise: Promise<Value>): Promise<Value> {
	promise.catch(() => undefined);
	return promise;
}

function callMethod(target: object, name: string, args: readonly unknown[]): unknown {
	const method: unknown = Reflect.get(target, name);
	if (typeof method !== "function") throw new TypeError(`Remote RPC port has no ${name}()`);
	return Reflect.apply(method, target, args);
}

function disposeRemote(reference: object): void {
	const dispose: unknown = Reflect.get(reference, Symbol.dispose);
	if (typeof dispose === "function") Reflect.apply(dispose, reference, []);
}

// The value that disconnects a stream, as workerd reports when the far side of a
// stream received over RPC goes away.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tests/js-rpc-test.js#L1696-L1704
function writableDisconnected(): Error {
	return new Error(
		"WritableStream received over RPC was disconnected because the remote execution context has ended.",
	);
}

// What the origin of a readable gets when the receiver releases it, or cancels
// it with a reason that does not travel.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tests/js-rpc-streams-cancellation-test.js#L25-L26
function readableReleased(): Error {
	return new Error("ReadableStream sent over RPC was canceled or released by the remote execution context.");
}

// Cap'n Web fails the whole session on a message over 32 MiB, so a larger reason
// stays behind and the far side gets its generic reason instead.
const maxReasonBytes = 16 * 1024 * 1024;

// A stream's cancel or abort reason, or a signal's, as a value the far side clones.
// Null when there is no reason or it cannot travel.
function encodeReason(reason: unknown): RpcValueEnvelope | null {
	if (reason === undefined) return null;
	try {
		const envelope = encodeRpcValue(reason);
		return envelope.externals.length === 0 && envelope.v8Serialized.byteLength <= maxReasonBytes
			? envelope
			: null;
	} catch {
		return null;
	}
}

// workerd's enhanced error serialization sends an error without its stack, so a
// reason never shows the far side's frames.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tests/js-rpc-streams-cancel-reason-mixed-test.js#L4-L9
function dropStacks(value: unknown, seen: Set<object>): void {
	forEachError(value, (error) => Reflect.deleteProperty(error, "stack"), seen);
}

function forEachError(value: unknown, visit: (error: Error) => void, seen: Set<object>): void {
	if (!isObjectLike(value) || seen.has(value)) return;
	seen.add(value);
	if (value instanceof Error) {
		visit(value);
		forEachError(Reflect.get(value, "cause"), visit, seen);
	}
	for (const key of Object.keys(value)) forEachError(Reflect.get(value, key), visit, seen);
}

// workerd does not trust a stack that arrives in an RPC value, so an error the
// far side sent gets the receiver's stack.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tests/rpc-error-test.js#L50-L57
function localStacks(value: unknown): void {
	forEachError(value, (error) => Error.captureStackTrace(error), new Set());
}

function decodeReason(envelope: unknown, fallback: () => unknown): unknown {
	if (envelope === null || envelope === undefined) return fallback();
	try {
		const reason = decodeRpcValue(envelope);
		dropStacks(reason, new Set());
		return reason;
	} catch {
		return fallback();
	}
}

const encoder = new TextEncoder();

// Streams over RPC carry bytes. A string chunk travels as its UTF-8 encoding.
function chunkBytes(chunk: unknown): Uint8Array {
	if (typeof chunk === "string") return encoder.encode(chunk);
	if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk.slice(0));
	if (ArrayBuffer.isView(chunk)) {
		return new Uint8Array(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
	}
	throw new TypeError("This ReadableStream did not return bytes.");
}

// The far side of a ReadableStream sent to another process. Cap'n Web's own
// stream transfer ends a stream received as a parameter when the call returns,
// so a stream travels as a port that the receiver duplicates and reads.
class ReadablePort extends DurableObjectRpcTarget {
	readonly #reader: ReadableStreamDefaultReader<unknown>;
	#done = false;

	constructor(stream: ReadableStream<unknown>) {
		super();
		this.#reader = readerOf(stream);
	}

	async read(): Promise<Uint8Array | null> {
		if (this.#done) return null;
		const result = await this.#reader.read();
		if (result.done) {
			this.#done = true;
			return null;
		}
		return chunkBytes(result.value);
	}

	async cancel(reason: unknown): Promise<void> {
		await this.#cancel(decodeReason(reason, readableReleased));
	}

	async #cancel(reason: unknown): Promise<void> {
		if (this.#done) return;
		this.#done = true;
		await this.#reader.cancel(reason);
	}

	[Symbol.dispose](): void {
		void this.#cancel(readableReleased()).catch(() => undefined);
	}
}

// The far side of a WritableStream sent to another process.
class WritablePort extends DurableObjectRpcTarget {
	readonly #writer: WritableStreamDefaultWriter<unknown>;
	#done = false;

	constructor(stream: WritableStream<unknown>) {
		super();
		this.#writer = writerOf(stream);
	}

	write(chunk: unknown): Promise<void> {
		return writeTo(this.#writer, chunk);
	}

	close(): Promise<void> {
		this.#done = true;
		return closeWriter(this.#writer);
	}

	abort(reason: unknown): Promise<void> {
		this.#done = true;
		return abortWriter(this.#writer, decodeReason(reason, writableDisconnected));
	}

	[Symbol.dispose](): void {
		if (this.#done) return;
		this.#done = true;
		void abortWriter(this.#writer, writableDisconnected()).catch(() => undefined);
	}
}

function readableFromPort(port: object): ReadableStream<Uint8Array> {
	let released = false;
	const release = (): void => {
		if (released) return;
		released = true;
		disposeRemote(port);
	};
	return new ReadableStream<Uint8Array>({
		async pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
			let chunk: unknown;
			try {
				chunk = await callMethod(port, "read", []);
			} catch (error: unknown) {
				release();
				throw error;
			}
			if (chunk === null) {
				release();
				controller.close();
			} else if (chunk instanceof Uint8Array) {
				controller.enqueue(chunk);
			} else {
				release();
				throw new TypeError("ReadableStream received over RPC sent a chunk that is not bytes.");
			}
		},
		async cancel(reason: unknown): Promise<void> {
			try {
				await callMethod(port, "cancel", [encodeReason(reason)]);
			} finally {
				release();
			}
		},
	});
}

function writableFromPort(port: object): WritableStream<unknown> {
	let released = false;
	const release = (): void => {
		if (released) return;
		released = true;
		disposeRemote(port);
	};
	return new WritableStream<unknown>({
		async write(chunk: unknown): Promise<void> {
			await callMethod(port, "write", [chunk]);
		},
		async close(): Promise<void> {
			try {
				await callMethod(port, "close", []);
			} finally {
				release();
			}
		},
		async abort(reason: unknown): Promise<void> {
			try {
				await callMethod(port, "abort", [encodeReason(reason)]);
			} finally {
				release();
			}
		},
	});
}

// The far side of an AbortSignal sent to another process. The receiver's copy
// aborts when this signal aborts, as workerd mirrors a signal across RPC.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/basics.c%2B%2B#L1252-L1300
class AbortSignalPort extends DurableObjectRpcTarget {
	readonly #signal: AbortSignal;

	constructor(signal: AbortSignal) {
		super();
		this.#signal = signal;
	}

	// Settles with the abort reason once the signal aborts.
	aborted(): Promise<RpcValueEnvelope | null> {
		const signal = this.#signal;
		if (signal.aborted) return Promise.resolve(encodeReason(signal.reason));
		return new Promise((resolveAbort) => {
			signal.addEventListener("abort", () => resolveAbort(encodeReason(signal.reason)), { once: true });
		});
	}
}

function signalFromPort(port: object, aborted: boolean, reason: unknown): AbortSignal {
	const controller = new AbortController();
	const abort = (envelope: unknown): void => {
		const decoded = decodeReason(envelope, () => undefined);
		if (decoded === undefined) controller.abort();
		else controller.abort(decoded);
	};
	if (aborted) {
		abort(reason);
		disposeRemote(port);
		return controller.signal;
	}
	const waiting: unknown = callMethod(port, "aborted", []);
	void Promise.resolve(waiting).then(
		(envelope: unknown) => abort(envelope),
		() => undefined,
	).finally(() => disposeRemote(port));
	return controller.signal;
}

// What the codec sends for a value that crosses by reference. The tag tells
// the receiver what to rebuild, since a Cap'n Web stub does not say what it
// points at.
function toPort(value: object): object | undefined {
	if (value instanceof AbortSignal) {
		return { aborted: value.aborted, reason: encodeReason(value.reason), signal: new AbortSignalPort(value) };
	}
	if (value instanceof ReadableStream) return { readable: new ReadablePort(value) };
	if (value instanceof WritableStream) return { writable: new WritablePort(value) };
	const capability = transportCapability(value);
	return capability === undefined ? undefined : { capability: new CapabilityPort(capability) };
}

function encodeValue(value: unknown): RpcValueEnvelope {
	return encodeRpcValue(value, { substitute: toPort });
}

function encodeError(error: unknown): RpcValueEnvelope {
	try {
		return encodeValue(error);
	} catch {
		const message = error instanceof Error ? error.message : String(error);
		return encodeRpcValue(new Error(message));
	}
}

// Keeps the far side's copy of a result until the caller releases it.
class ResultHolder extends DurableObjectRpcTarget {
	#value: unknown;

	constructor(value: unknown) {
		super();
		this.#value = value;
	}

	[Symbol.dispose](): void {
		const value = this.#value;
		this.#value = undefined;
		disposeValue(value);
	}
}

// Runs one call that arrived from the other process and encodes its outcome.
// The received stubs are the caller's references, released once the call
// ends: the callee holds its own copies, as with a local call.
async function serveCall(
	start: (args: readonly unknown[] | undefined) => CallOutcome,
	envelope: unknown,
): Promise<Reply> {
	const received: Capability[] = [];
	try {
		const args = decodeReceived(envelope, received, undefined, true);
		if (args !== undefined && !Array.isArray(args)) throw new TypeError("Remote RPC arguments are invalid");
		const value: unknown = await start(args).value;
		try {
			const encoded = encodeValue(value);
			return isObjectLike(value) ? { holder: new ResultHolder(value), value: encoded } : { value: encoded };
		} catch (error: unknown) {
			disposeValue(value);
			throw error;
		}
	} catch (error: unknown) {
		return { error: encodeError(error) };
	} finally {
		for (const capability of received) capability.dispose();
	}
}

// What another process reaches for one capability of this process. Cap'n Web
// counts the far side's references and disposes the port after the last one.
export class CapabilityPort extends DurableObjectRpcTarget {
	#capability: Capability | undefined;

	constructor(capability: Capability) {
		super();
		this.#capability = capability;
	}

	call(path: unknown, envelope: unknown): Promise<Reply> {
		const capability = this.#capability;
		return serveCall((args) => {
			if (capability === undefined) return failedOutcome(disposedStubError());
			if (!Array.isArray(path) || !path.every((name) => typeof name === "string")) {
				return failedOutcome(new TypeError("Remote RPC path is invalid"));
			}
			return capability.call(path, args);
		}, envelope);
	}

	[Symbol.dispose](): void {
		const capability = this.#capability;
		this.#capability = undefined;
		capability?.dispose();
	}
}

/** Serves a call that names its own capability, such as a fresh entrypoint instance. */
export function serveRemoteCall(
	capability: Capability,
	path: unknown,
	envelope: unknown,
): Promise<Reply> {
	return new CapabilityPort(capability).call(path, envelope).finally(() => capability.dispose());
}

// Rebuilds each value that crossed by reference: a capability becomes a loopback
// stub owned by `owner`, and a stream becomes a local stream. The capabilities
// are collected so the receiver can release them. Cap'n Web disposes what a
// call's parameters hold when the call returns, so a parameter's reference is
// duplicated to outlive the call, as a stream the callee keeps must.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tests/js-rpc-test.js#L1839-L1856
function decodeReceived(
	envelope: unknown,
	received: Capability[],
	owner: ExecutionContext | undefined,
	parameters = false,
): unknown {
	const own = (reference: unknown): object => {
		if (!isObjectLike(reference)) throw new TypeError("Remote RPC reference is invalid");
		if (!parameters) return reference;
		const duplicate: unknown = callMethod(reference, "dup", []);
		if (!isObjectLike(duplicate)) throw new TypeError("Remote RPC reference cannot be duplicated");
		return duplicate;
	};
	// A parameter's stream belongs to the callee's event, which releases it if unused.
	const adopt = <Stream extends ReadableStream | WritableStream>(stream: Stream): Stream => {
		if (parameters) adoptReceivedStream(stream);
		return stream;
	};
	const value = decodeRpcValue(envelope, {
		revive(_kind, tagged): unknown {
			const capability: unknown = Reflect.get(tagged, "capability");
			if (capability !== undefined) {
				const remote = new RemoteCapability(own(capability));
				received.push(remote);
				return createStub(remote, owner);
			}
			const readable: unknown = Reflect.get(tagged, "readable");
			if (readable !== undefined) return adopt(readableFromPort(own(readable)));
			const writable: unknown = Reflect.get(tagged, "writable");
			if (writable !== undefined) return adopt(writableFromPort(own(writable)));
			const signal: unknown = Reflect.get(tagged, "signal");
			if (signal !== undefined) {
				return signalFromPort(own(signal), Reflect.get(tagged, "aborted") === true, Reflect.get(tagged, "reason"));
			}
			throw new TypeError("Remote RPC reference has an unknown kind");
		},
	});
	localStacks(value);
	return value;
}

function receiveReply(reply: unknown, owner: ExecutionContext | undefined): unknown {
	if (!isObjectLike(reply)) throw new TypeError("Remote RPC reply is invalid");
	const holder: unknown = Reflect.get(reply, "holder");
	const releaseHolder = (): void => {
		if (isObjectLike(holder)) disposeRemote(holder);
	};
	if (Reflect.has(reply, "error")) {
		releaseHolder();
		const ignored: Capability[] = [];
		const error = decodeReceived(Reflect.get(reply, "error"), ignored, undefined);
		for (const capability of ignored) capability.dispose();
		throw transferError(error);
	}
	const received: Capability[] = [];
	let value: unknown;
	try {
		value = decodeReceived(Reflect.get(reply, "value"), received, owner);
	} catch (error: unknown) {
		releaseHolder();
		throw error;
	}
	// A value without capabilities holds nothing on the far side.
	if (received.length === 0) {
		releaseHolder();
		return value;
	}
	let released = false;
	const release = (): void => {
		if (released) return;
		released = true;
		stopOwning();
		for (const capability of received) capability.dispose();
		releaseHolder();
	};
	// The caller's event owns the result, as with a local call.
	const stopOwning = onExecutionContextRelease(owner, release);
	const [first] = received;
	if (isLoopbackStub(value) && received.length === 1 && first instanceof RemoteCapability) {
		first.onDispose(release);
	} else if (isObjectLike(value) && !Object.hasOwn(value, Symbol.dispose)) {
		Object.defineProperty(value, Symbol.dispose, {
			configurable: true,
			enumerable: false,
			value: release,
			writable: true,
		});
	}
	return value;
}

/** Sends one call to another process. `send` delivers the encoded arguments and returns its reply. */
export function callRemote(
	args: readonly unknown[] | undefined,
	send: (envelope: RpcValueEnvelope) => Promise<unknown>,
): CallOutcome {
	const callerContext = currentExecutionContext();
	let release = (): void => undefined;
	let envelope: RpcValueEnvelope;
	try {
		if (args === undefined) {
			envelope = encodeValue(undefined);
		} else {
			const cloned = cloneArgumentsForTransport(args, callerContext);
			release = cloned.release;
			envelope = encodeValue(cloned.values);
		}
	} catch (error: unknown) {
		release();
		return failedOutcome(error);
	}
	// A Durable Object's call leaves after its earlier writes are durable.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/worker-rpc.c%2B%2B#L1257-L1272
	const outputLock = waitForOutputGate();
	const value = settle(
		(async (): Promise<unknown> => {
			let reply: unknown;
			try {
				await (outputLock ?? null);
				reply = await send(envelope);
			} finally {
				release();
			}
			return receiveReply(reply, callerContext);
		})(),
	);
	return {
		pipeline: settle(
			value.then(
				(result) => pipelineCapability(result, callerContext),
				(error: unknown) => Promise.reject(pipelinedRejection(error)),
			),
		),
		value,
	};
}

// Calls pipelined on a rejected call report the rejection as it was when it
// arrived, so a later change to the error does not show. Reading it runs the
// error's `overloaded` and `retryable` getters, and when one throws, pipelined
// calls get a fixed error instead while the caller still gets the original.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/worker-rpc.c%2B%2B#L1450-L1468
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/jsg/value.h#L1424-L1436
function pipelinedRejection(error: unknown): unknown {
	try {
		if (isObjectLike(error)) {
			Reflect.get(error, "overloaded");
			Reflect.get(error, "retryable");
		}
		return transferError(error);
	} catch {
		return new Error("The RPC call failed with an error that could not be serialized.");
	}
}

// A capability in another process, reached through its port.
export class RemoteCapability implements Capability {
	#port: object | undefined;
	readonly #disposers: (() => void)[] = [];

	// An undefined port makes an already released capability.
	constructor(port: object | undefined) {
		this.#port = port;
	}

	call(path: readonly string[], args: readonly unknown[] | undefined): CallOutcome {
		const port = this.#port;
		if (port === undefined) return failedOutcome(disposedStubError());
		return callRemote(args, async (envelope) => await callMethod(port, "call", [[...path], envelope]));
	}

	dup(): Capability {
		const port = this.#port;
		if (port === undefined) return new RemoteCapability(undefined);
		const duplicate: unknown = callMethod(port, "dup", []);
		if (!isObjectLike(duplicate)) throw new TypeError("Remote RPC port cannot be duplicated");
		return new RemoteCapability(duplicate);
	}

	// Runs `disposer` when this capability is released.
	onDispose(disposer: () => void): void {
		if (this.#port === undefined) disposer();
		else this.#disposers.push(disposer);
	}

	dispose(): void {
		const port = this.#port;
		if (port === undefined) return;
		this.#port = undefined;
		disposeRemote(port);
		for (const disposer of this.#disposers.splice(0)) disposer();
	}
}
