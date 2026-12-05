import { Buffer } from "node:buffer";

import { rivetEnvoyMessageBytes } from "../../../internal/rivet-limits.js";
import {
	invokeCapnWebHttpBatchMethod,
	invokeCapnWebHttpBatchResponse,
	invokeCapnWebInjectedHttpBatchMethod,
} from "./capnweb.js";
import {
	decodeRpcValue,
	encodeRpcValue,
	getRpcValueExternalCount,
	prepareThrownRpcError,
	type RpcValueEnvelope,
} from "./codec.js";
import type {
	DurableObjectRpcContinuation,
	DurableObjectRpcContinuationStore,
} from "./continuations.js";
import { DurableObjectRpcTarget } from "./target.js";

export type DurableObjectRpcHttpHandler = (
	value: unknown,
) => unknown | Promise<unknown>;

export interface DurableObjectRpcHttpCallOptions {
	/**
	 * Sends a call whose envelope has no externals without a Cap'n Web batch. Undefined when the
	 * object cannot take it that way, and the call goes in a batch instead. See action.ts.
	 */
	readonly sendWithoutBatch?: (
		v8Serialized: Uint8Array,
		signal: AbortSignal | undefined,
	) => Promise<DurableObjectRpcHttpResult | undefined>;
	readonly fetch?: (request: Request) => Response | Promise<Response>;
	readonly signal?: AbortSignal;
}

export interface DurableObjectRpcHttpTargetOptions {
	readonly continuations?: DurableObjectRpcContinuationStore;
}

export type DurableObjectRpcHttpResult =
	| {
			readonly kind: "session";
			readonly continuation: DurableObjectRpcContinuation;
	  }
	| {
			readonly kind: "value";
			readonly value: unknown;
	  };

type DurableObjectRpcHttpExchangeResult =
	| {
			readonly kind: "session";
			readonly continuation: DurableObjectRpcContinuation;
	  }
	| {
			readonly kind: "value";
			readonly envelope: RpcValueEnvelope;
	  };

export class DurableObjectRpcSessionRequiredError extends Error {
	readonly continuation: DurableObjectRpcContinuation | undefined;

	constructor(
		direction: "input" | "output",
		continuation?: DurableObjectRpcContinuation,
	) {
		super(
			`Durable Object RPC ${direction} contains live externals and requires a session`,
		);
		this.name = "DurableObjectRpcSessionRequiredError";
		this.continuation = continuation;
	}
}

export class DurableObjectRpcHttpTarget extends DurableObjectRpcTarget {
	readonly #continuations: DurableObjectRpcContinuationStore | undefined;
	readonly #handler: DurableObjectRpcHttpHandler;

	constructor(
		handler: DurableObjectRpcHttpHandler,
		options: DurableObjectRpcHttpTargetOptions = {},
	) {
		super();
		this.#continuations = options.continuations;
		this.#handler = handler;
	}

	async exchange(envelope: unknown): Promise<DurableObjectRpcHttpExchangeResult> {
		if (getRpcValueExternalCount(envelope) !== 0) {
			throw new DurableObjectRpcSessionRequiredError("input");
		}
		let encoded: RpcValueEnvelope;
		try {
			encoded = encodeRpcValue(await this.#handler(decodeRpcValue(envelope)));
		} catch (error) {
			throw prepareThrownRpcError(error);
		}
		if (encoded.externals.length !== 0) {
			if (this.#continuations === undefined) {
				throw new DurableObjectRpcSessionRequiredError("output");
			}
			return {
				continuation: this.#continuations.retain(encoded),
				kind: "session",
			};
		}
		return { envelope: encoded, kind: "value" };
	}

	/** A result that an RPC action could not carry. See action.ts. */
	claimContinuation(token: unknown): unknown {
		if (typeof token !== "string" || token.length === 0) {
			throw new Error("Durable Object RPC continuation token is invalid");
		}
		if (this.#continuations === undefined) {
			throw new Error("Durable Object RPC continuation is missing, expired, or claimed");
		}
		return this.#continuations.claim(token);
	}

	async releaseContinuation(token: unknown): Promise<boolean> {
		if (typeof token !== "string" || token.length === 0) {
			throw new Error("Durable Object RPC continuation token is invalid");
		}
		if (this.#continuations === undefined) return false;
		return this.#continuations.release(token);
	}
}

export function decodeContinuation(value: unknown): DurableObjectRpcContinuation {
	if (typeof value !== "object" || value === null) {
		throw new Error("Durable Object RPC returned an invalid continuation");
	}
	const token: unknown = Reflect.get(value, "token");
	const expiresAt: unknown = Reflect.get(value, "expiresAt");
	if (
		typeof token !== "string" ||
		token.length === 0 ||
		typeof expiresAt !== "number" ||
		!Number.isFinite(expiresAt)
	) {
		throw new Error("Durable Object RPC returned an invalid continuation");
	}
	return { expiresAt, token };
}

function decodeHttpExchangeResult(value: unknown): DurableObjectRpcHttpResult {
	if (typeof value !== "object" || value === null) {
		throw new Error("Durable Object RPC returned an invalid HTTP result");
	}
	const kind: unknown = Reflect.get(value, "kind");
	if (kind === "value") {
		return { kind, value: decodeRpcValue(Reflect.get(value, "envelope")) };
	}
	if (kind === "session") {
		return {
			continuation: decodeContinuation(Reflect.get(value, "continuation")),
			kind,
		};
	}
	throw new Error("Durable Object RPC returned an invalid HTTP result");
}

// A Durable Object RPC call is one message to the Engine, with binary data in base64. A call over
// the Engine's message limit would fail with a bare 500, so it fails here with the limit instead.

function assertFitsRivetMessage(body: string): void {
	const bytes = Buffer.byteLength(body, "utf8");
	if (bytes <= rivetEnvoyMessageBytes) return;
	throw new RangeError(
		`This Durable Object RPC call is ${bytes} bytes on the wire. Rivet's Engine takes at most ${rivetEnvoyMessageBytes} bytes (32 MiB) in one message, and binary data counts 4/3 of its size. Send large data with stub.fetch(), which streams it.`,
	);
}

// The answers of an object that stopped while a request was in flight, which may have run. A request
// sent once (an RPC action, or its claim) is not sent again, and fails as workerd fails a call whose
// connection to the object was lost: workerd marks such a DISCONNECTED error `retryable`, so the
// caller can choose to send it again.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/jsg/util.c%2B%2B#L227-L231
// Rivet Engine 3.1.2 answers `guard.request_outcome_unknown` for a request whose actor stopped,
// or whose node's connection ended, after it received the request.
// https://github.com/rivet-dev/rivet/blob/a3970853120b1f7ef6df5fe03b64b3ec5b9032cb/engine/packages/pegboard-gateway/src/http_tunnel.rs#L136-L145
const objectStoppedErrors: ReadonlySet<string> = new Set([
	"actor.dropped_reply",
	"actor.stopping",
	"guard.actor_stopped_while_waiting",
	"guard.request_outcome_unknown",
]);

// The `group.code` that Rivet sets on a rejection names the cause, such as storage that is
// unavailable, so the caller's error keeps it.
export function durableObjectRpcRequestFailedError(
	status: number,
	statusText: string,
	rivetError: string | undefined,
	sentOnce = false,
): Error {
	const error = new Error(
		`RPC request failed: ${status} ${statusText}${rivetError === undefined ? "" : ` (${rivetError})`}`,
	);
	if (sentOnce && rivetError !== undefined && objectStoppedErrors.has(rivetError)) {
		Reflect.set(error, "retryable", true);
	}
	return error;
}

async function invokeHttpRpcMethod(
	endpoint: string,
	methodName: string,
	args: readonly unknown[],
	options: DurableObjectRpcHttpCallOptions,
	sentOnce = false,
): Promise<unknown> {
	options.signal?.throwIfAborted();
	const request = new Request(endpoint, { signal: options.signal });
	const injectedFetch = options.fetch;
	if (injectedFetch === undefined) {
		return invokeCapnWebHttpBatchMethod(request, methodName, args);
	}
	return invokeCapnWebInjectedHttpBatchMethod(
		async (body) => {
			assertFitsRivetMessage(body);
			const response = await injectedFetch(
				new Request(request, { body, method: "POST" }),
			);
			if (!response.ok) {
				await response.body?.cancel();
				throw durableObjectRpcRequestFailedError(
					response.status,
					response.statusText,
					response.headers.get("x-rivet-error") ?? undefined,
					sentOnce,
				);
			}
			const responseBody = await response.text();
			return responseBody === "" ? [] : responseBody.split("\n");
		},
		methodName,
		args,
	);
}

export async function beginDurableObjectRpcHttp(
	endpoint: string,
	value: unknown,
	options: DurableObjectRpcHttpCallOptions = {},
): Promise<DurableObjectRpcHttpResult> {
	options.signal?.throwIfAborted();
	const encoded = encodeRpcValue(value);
	return beginDurableObjectRpcHttpEnvelope(endpoint, encoded, options);
}

export async function beginDurableObjectRpcHttpEnvelope(
	endpoint: string,
	encoded: RpcValueEnvelope,
	options: DurableObjectRpcHttpCallOptions = {},
): Promise<DurableObjectRpcHttpResult> {
	if (encoded.externals.length !== 0) {
		throw new DurableObjectRpcSessionRequiredError("input");
	}
	const sent = await options.sendWithoutBatch?.(encoded.v8Serialized, options.signal);
	if (sent !== undefined) return sent;
	return decodeHttpExchangeResult(
		await invokeHttpRpcMethod(endpoint, "exchange", [encoded], options),
	);
}

export async function callDurableObjectRpcHttp(
	endpoint: string,
	value: unknown,
	options: DurableObjectRpcHttpCallOptions = {},
): Promise<unknown> {
	const result = await beginDurableObjectRpcHttp(endpoint, value, options);
	if (result.kind === "session") {
		throw new DurableObjectRpcSessionRequiredError(
			"output",
			result.continuation,
		);
	}
	return result.value;
}

/**
 * Claims a result that an RPC action could not carry. Its error is the object's thrown error. The
 * caller's `fetch` sends the claim once.
 */
export async function claimDurableObjectRpcHttpContinuation(
	endpoint: string,
	continuation: DurableObjectRpcContinuation,
	options: DurableObjectRpcHttpCallOptions,
): Promise<unknown> {
	return decodeRpcValue(
		await invokeHttpRpcMethod(endpoint, "claimContinuation", [continuation.token], options, true),
	);
}

export async function releaseDurableObjectRpcHttpContinuation(
	endpoint: string,
	continuation: DurableObjectRpcContinuation,
	options: DurableObjectRpcHttpCallOptions = {},
): Promise<boolean> {
	const released = await invokeHttpRpcMethod(
		endpoint,
		"releaseContinuation",
		[continuation.token],
		options,
	);
	if (typeof released !== "boolean") {
		throw new Error("Durable Object RPC returned an invalid release result");
	}
	return released;
}

// Cap'n Web schedules one Fetch request for the queued batch and the server
// drains every promise produced by that batch before returning the response.
// https://github.com/cloudflare/capnweb/blob/7702075d4122e6808512ee50acc591310b77da7a/src/batch.ts#L80-L169

export function handleDurableObjectRpcHttp(
	request: Request,
	target: DurableObjectRpcTarget,
): Promise<Response> {
	return invokeCapnWebHttpBatchResponse(request, target);
}

// The adapter delegates exactly one already-routed Fetch request to Cap'n Web;
// it does not create or own an HTTP server or actor lifecycle.
// https://github.com/cloudflare/capnweb/blob/7702075d4122e6808512ee50acc591310b77da7a/src/batch.ts#L134-L169
