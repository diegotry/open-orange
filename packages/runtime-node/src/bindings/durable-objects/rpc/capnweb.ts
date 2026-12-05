import { types } from "node:util";

import { errorMessage } from "../../unknown-values.js";
import capnweb, { type CapnWebRpcTransport, type CapnWebStub } from "./capnweb-module.js";

export type { CapnWebRpcTransport, CapnWebStub };

const {
	deserialize,
	newHttpBatchRpcResponse,
	newHttpBatchRpcSession,
	newWebSocketRpcSession,
	RpcSession,
	RpcStub,
	RpcTarget,
} = capnweb;

let activeHttpBatchSessions = 0;

// Expressions that refer to a session's exports, imports, or pipes. Cap'n Web writes a literal array
// inside another array, so an array that starts with a string is always an expression.
// https://github.com/cloudflare/capnweb/blob/7702075d4122e6808512ee50acc591310b77da7a/protocol.md
const sessionExpressions: ReadonlySet<string> = new Set([
	"export",
	"import",
	"pipeline",
	"promise",
	"readable",
	"writable",
]);

function refersToSession(expression: unknown): boolean {
	if (Array.isArray(expression)) {
		if (typeof expression[0] === "string" && sessionExpressions.has(expression[0])) return true;
		return expression.some(refersToSession);
	}
	if (typeof expression === "object" && expression !== null) {
		return Object.values(expression).some(refersToSession);
	}
	return false;
}

// Two Cap'n Web sessions joined in memory. `observe` sees each message that the first one sends.
function memoryTransportPair(
	observe: (message: string) => void,
): readonly [CapnWebRpcTransport, CapnWebRpcTransport] {
	const queue = (): { push(message: string): void; receive(): Promise<string> } => {
		const messages: string[] = [];
		const waiting: ((message: string) => void)[] = [];
		return {
			push(message) {
				const waiter = waiting.shift();
				if (waiter === undefined) messages.push(message);
				else waiter(message);
			},
			receive() {
				const message = messages.shift();
				return message === undefined
					? new Promise<string>((resolve) => waiting.push(resolve))
					: Promise.resolve(message);
			},
		};
	};
	const toFirst = queue();
	const toSecond = queue();
	return [
		{
			receive: () => toFirst.receive(),
			send(message) {
				observe(message);
				toSecond.push(message);
			},
		},
		{ receive: () => toSecond.receive(), send: (message) => toFirst.push(message) },
	];
}

// Whether Cap'n Web encodes `value` without running any of its code: an error, a plain array, or a
// plain object (prototype Object.prototype) whose fields are data properties holding primitives or
// such values, down to Cap'n Web's depth limit. A null-prototype object is not one: Cap'n Web
// refuses it and converts it to a string for the error message, which can run its code. Cap'n Web reads an error's name,
// message, enumerable own fields, `cause`, and `errors`, and not its `stack`. Anything else, such
// as a getter, a Proxy, a Date, a Blob, or a class instance, can run code while it is encoded. The
// walk reads only property descriptors, so it runs none.
// https://github.com/cloudflare/capnweb/blob/7702075d4122e6808512ee50acc591310b77da7a/src/serialize.ts#L526-L581
function encodesAsData(value: unknown, depth: number, seen: Set<object>): boolean {
	if (typeof value === "function") return false;
	if (typeof value !== "object" || value === null || depth >= 256 || seen.has(value)) return true;
	if (types.isProxy(value)) return false;
	seen.add(value);
	const prototype: unknown = Object.getPrototypeOf(value);
	let keys: string[];
	if (value instanceof Error) {
		keys = ["name", "message", ...Object.keys(value).filter((key) => key !== "name" && key !== "message" && key !== "stack")];
		if ("cause" in value) keys.push("cause");
		if (value instanceof AggregateError) keys.push("errors");
	} else if (prototype === Object.prototype || prototype === Array.prototype) {
		keys = Object.keys(value);
	} else {
		return false;
	}
	return keys.every((key) => {
		let descriptor: PropertyDescriptor | undefined;
		for (let owner: object | null = value; owner !== null && descriptor === undefined; owner = Object.getPrototypeOf(owner)) {
			descriptor = Object.getOwnPropertyDescriptor(owner, key);
		}
		if (descriptor === undefined) return true;
		if (descriptor.get !== undefined || descriptor.set !== undefined) return false;
		return encodesAsData(descriptor.value, depth + 1, seen);
	});
}

/**
 * Encodes a thrown value as a Cap'n Web session sends an RPC rejection, which is how a batch sends
 * it: with the same depth limit, and a field that cannot be encoded left out. Undefined when the
 * value must be sent in a session: it holds anything but data (see `encodesAsData`), which may run
 * code while it is encoded, so only that session encodes it, once.
 */
export async function encodeCapnWebRejection(thrown: unknown): Promise<string | undefined> {
	if (!encodesAsData(thrown, 0, new Set())) return undefined;
	let payload: unknown;
	const [objectSide, callerSide] = memoryTransportPair((message) => {
		const parsed: unknown = JSON.parse(message);
		// A rejection, or an abort when the rejection itself cannot be encoded, as in a batch.
		if (Array.isArray(parsed) && payload === undefined) {
			if (parsed[0] === "reject") payload = parsed[2];
			else if (parsed[0] === "abort") payload = parsed[1];
		}
	});
	class Rejecting extends RpcTarget {
		reject(): never {
			throw thrown;
		}
	}
	new RpcSession(objectSide, new Rejecting());
	const caller = new RpcSession(callerSide).getRemoteMain();
	try {
		await caller.reject?.();
	} catch {
		// The rejection is the point; its encoding was observed on the way.
	} finally {
		caller[Symbol.dispose]();
	}
	return payload === undefined || refersToSession(payload) ? undefined : JSON.stringify(payload);
}

export function deserializeCapnWebValue(encoded: string): unknown {
	return deserialize(encoded);
}

export type CapnWebHttpBatchSender = (
	body: string,
) => readonly string[] | Promise<readonly string[]>;

class InjectedHttpBatchTransport {
	#aborted: unknown;
	readonly #batchToReceive: Promise<readonly string[]>;
	readonly #batchToSend: string[] = [];
	#receiveIndex = 0;

	constructor(sendBatch: CapnWebHttpBatchSender) {
		this.#batchToReceive = new Promise<void>((resolve) =>
			setImmediate(resolve),
		).then(async () => {
			if (this.#aborted !== undefined) throw this.#aborted;
			return await sendBatch(this.#batchToSend.join("\n"));
		});
	}

	abort(reason: unknown): void {
		this.#aborted = reason;
	}

	async receive(): Promise<string> {
		const batch = await this.#batchToReceive;
		const message = batch[this.#receiveIndex];
		this.#receiveIndex += 1;
		if (message === undefined) throw new Error("Batch RPC request ended");
		return message;
	}

	send(message: string): void {
		this.#batchToSend.push(message);
	}
}

export function inheritCapnWebRpcTarget(constructor: Function): void {
	Object.setPrototypeOf(constructor.prototype, RpcTarget.prototype);
}

export function isCapnWebRpcStub(value: object): boolean {
	return value instanceof RpcStub;
}

export function isCapnWebRpcTarget(value: object): boolean {
	return value instanceof RpcTarget;
}

export function getCapnWebRpcStubConstructor(): Function {
	return RpcStub;
}

export async function invokeCapnWebHttpBatchResponse(
	request: Request,
	target: object,
): Promise<Response> {
	return await newHttpBatchRpcResponse(request, target);
}

export function invokeCapnWebWebSocketSession(
	webSocket: object,
	target: object,
): CapnWebStub {
	return newWebSocketRpcSession(webSocket, target);
}

export function openCapnWebHttpBatchSession(url: string): CapnWebStub {
	return newHttpBatchRpcSession(url);
}

// Sends Cap'n Web's "abort" message, so the peer fails every pending and
// later call on the session with `error`.
// https://github.com/cloudflare/capnweb/blob/7702075d4122e6808512ee50acc591310b77da7a/protocol.md
export function sendCapnWebAbort(
	webSocket: { send(data: string): void },
	error: unknown,
): void {
	const name =
		error instanceof Error && typeof error.name === "string" ? error.name : "Error";
	const message = errorMessage(error);
	webSocket.send(JSON.stringify(["abort", ["error", name, message]]));
}

export function openCapnWebWebSocketClientSession(webSocket: object): CapnWebStub {
	return newWebSocketRpcSession(webSocket);
}

export async function invokeCapnWebHttpBatchMethod(
	endpoint: Request,
	methodName: string,
	args: readonly unknown[],
): Promise<unknown> {
	const session = newHttpBatchRpcSession(endpoint);
	activeHttpBatchSessions += 1;
	try {
		return await session[methodName](...args);
	} finally {
		try {
			session[Symbol.dispose]();
		} finally {
			activeHttpBatchSessions -= 1;
		}
	}
}

export async function invokeCapnWebInjectedHttpBatchMethod(
	sendBatch: CapnWebHttpBatchSender,
	methodName: string,
	args: readonly unknown[],
): Promise<unknown> {
	const session = openCapnWebRpcSession(new InjectedHttpBatchTransport(sendBatch));
	activeHttpBatchSessions += 1;
	try {
		return await session[methodName](...args);
	} finally {
		try {
			session[Symbol.dispose]();
		} finally {
			activeHttpBatchSessions -= 1;
		}
	}
}

// Opens a Cap'n Web session over a caller-provided text transport and returns
// the peer's main stub. `localMain` is what the peer's main stub calls.
export function openCapnWebRpcSession(
	transport: CapnWebRpcTransport,
	localMain?: object,
): CapnWebStub {
	return new RpcSession(transport, localMain).getRemoteMain();
}

// Like `openCapnWebRpcSession`, plus the session's live import and export counts. A call in
// flight, a held result stub, and a stream being read each hold an import.
export function openCapnWebRpcSessionWithStats(
	transport: CapnWebRpcTransport,
	localMain?: object,
): { main: CapnWebStub; stats(): { exports: number; imports: number } } {
	const session = new RpcSession(transport, localMain);
	return { main: session.getRemoteMain(), stats: () => session.getStats() };
}

export function getActiveCapnWebHttpBatchSessionCount(): number {
	return activeHttpBatchSessions;
}
