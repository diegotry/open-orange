import { Buffer } from "node:buffer";

import { rivetEnvoyMessageBytes } from "../../../internal/rivet-limits.js";
import {
	deserializeCapnWebValue,
	invokeCapnWebHttpBatchMethod,
	invokeCapnWebHttpBatchResponse,
	invokeCapnWebInjectedHttpBatchMethod,
	serializeCapnWebValue,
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

// A call whose envelope has no externals can go to the object's RPC route as its V8 bytes, without
// a Cap'n Web batch session around it. The request carries this header, and the response names its
// result in it. A node that takes direct calls says so in this header on its Cap'n Web replies too.
// A caller sends an object direct calls only after that object answered with it, so an object on a
// node of an older version only ever gets Cap'n Web. During a rollout objects move from older nodes
// to newer ones, never back.
export const directRpcHeader = "x-open-orange-rpc";
const directRpcSupported = "supported";

// Objects that answered with `directRpcSupported`, by Durable Object ID. Bounded: when it fills, it
// starts over, and each object's next call goes over Cap'n Web once more.
const directRpcObjects = new Set<string>();
const directRpcObjectsLimit = 100_000;

function rememberDirectRpcObject(response: Response, objectId: string | undefined): void {
	if (objectId === undefined || response.headers.get(directRpcHeader) !== directRpcSupported) return;
	if (directRpcObjects.size >= directRpcObjectsLimit) directRpcObjects.clear();
	directRpcObjects.add(objectId);
}

/** Marks a Cap'n Web reply from this node as coming from a node that takes direct calls. */
export function advertiseDirectRpc(response: Response): Response {
	response.headers.set(directRpcHeader, directRpcSupported);
	return response;
}

export interface DurableObjectRpcHttpCallOptions {
	readonly fetch?: (request: Request) => Response | Promise<Response>;
	readonly signal?: AbortSignal;
	// The Durable Object the call goes to; with `fetch`, it lets later calls go direct.
	readonly objectId?: string;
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

	async releaseContinuation(token: unknown): Promise<boolean> {
		if (typeof token !== "string" || token.length === 0) {
			throw new Error("Durable Object RPC continuation token is invalid");
		}
		if (this.#continuations === undefined) return false;
		return this.#continuations.release(token);
	}
}

function decodeContinuation(value: unknown): DurableObjectRpcContinuation {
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

function assertFitsRivetMessage(bytes: number): void {
	if (bytes <= rivetEnvoyMessageBytes) return;
	throw new RangeError(
		`This Durable Object RPC call is ${bytes} bytes on the wire. Rivet's Engine takes at most ${rivetEnvoyMessageBytes} bytes (32 MiB) in one message, and binary data counts 4/3 of its size. Send large data with stub.fetch(), which streams it.`,
	);
}

async function invokeHttpRpcMethod(
	endpoint: string,
	methodName: string,
	args: readonly unknown[],
	options: DurableObjectRpcHttpCallOptions,
): Promise<unknown> {
	options.signal?.throwIfAborted();
	const request = new Request(endpoint, { signal: options.signal });
	const injectedFetch = options.fetch;
	if (injectedFetch === undefined) {
		return invokeCapnWebHttpBatchMethod(request, methodName, args);
	}
	return invokeCapnWebInjectedHttpBatchMethod(
		async (body) => {
			assertFitsRivetMessage(Buffer.byteLength(body, "utf8"));
			const response = await injectedFetch(
				new Request(request, { body, method: "POST" }),
			);
			rememberDirectRpcObject(response, options.objectId);
			if (!response.ok) {
				await response.body?.cancel();
				// The `group.code` that Rivet sets on a rejection names the cause, such as storage
				// that is unavailable, so the caller's error keeps it.
				const code = response.headers.get("x-rivet-error");
				throw new Error(
					`RPC request failed: ${response.status} ${response.statusText}${code === null ? "" : ` (${code})`}`,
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
	if (options.fetch !== undefined && options.objectId !== undefined && directRpcObjects.has(options.objectId)) {
		return await exchangeDirect(endpoint, encoded, options.fetch, options.signal);
	}
	return decodeHttpExchangeResult(
		await invokeHttpRpcMethod(endpoint, "exchange", [encoded], options),
	);
}

async function exchangeDirect(
	endpoint: string,
	encoded: RpcValueEnvelope,
	fetch: NonNullable<DurableObjectRpcHttpCallOptions["fetch"]>,
	signal: AbortSignal | undefined,
): Promise<DurableObjectRpcHttpResult> {
	signal?.throwIfAborted();
	// The Engine carries a binary body as base64, 4/3 of its size.
	assertFitsRivetMessage(Math.ceil((encoded.v8Serialized.byteLength * 4) / 3));
	const response = await fetch(
		new Request(endpoint, {
			body: encoded.v8Serialized,
			headers: { "content-type": "application/octet-stream", [directRpcHeader]: "call" },
			method: "POST",
			signal,
		}),
	);
	const kind = response.headers.get(directRpcHeader);
	if (!response.ok || kind === null) {
		await response.body?.cancel();
		const code = response.headers.get("x-rivet-error");
		throw new Error(
			`RPC request failed: ${response.status} ${response.statusText}${code === null ? "" : ` (${code})`}`,
		);
	}
	switch (kind) {
		case "value":
			return {
				kind: "value",
				value: decodeRpcValue({ externals: [], v8Serialized: new Uint8Array(await response.arrayBuffer()) }),
			};
		case "session":
			return { continuation: decodeContinuation(JSON.parse(await response.text())), kind: "session" };
		case "error":
			throw deserializeCapnWebValue(await response.text());
		default:
			throw new Error("Durable Object RPC returned an invalid direct result");
	}
}

// The object's side of a direct call: the same exchange as over Cap'n Web, with the result's V8
// bytes as the body and a thrown error in Cap'n Web's encoding.
export async function handleDurableObjectRpcDirect(
	request: Request,
	target: DurableObjectRpcHttpTarget,
): Promise<Response> {
	let result: DurableObjectRpcHttpExchangeResult;
	try {
		const v8Serialized = new Uint8Array(await request.arrayBuffer());
		result = await target.exchange({ externals: [], v8Serialized });
	} catch (error) {
		return new Response(serializeCapnWebValue(error), {
			headers: { "content-type": "application/json", [directRpcHeader]: "error" },
		});
	}
	if (result.kind === "session") {
		return new Response(JSON.stringify(result.continuation), {
			headers: { "content-type": "application/json", [directRpcHeader]: "session" },
		});
	}
	return new Response(result.envelope.v8Serialized, {
		headers: { "content-type": "application/octet-stream", [directRpcHeader]: "value" },
	});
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
