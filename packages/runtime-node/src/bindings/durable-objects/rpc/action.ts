import { Buffer } from "node:buffer";
import { STATUS_CODES } from "node:http";

import { rivetEnvoyMessageBytes } from "../../../internal/rivet-limits.js";
import type { RivetActorHandle } from "../../../internal/rivetkit.js";
import { retryDurableObjectAdmission } from "../admission.js";
import { durableObjectPrivateRoutes, generationRetiredError } from "../routes.js";
import { deserializeCapnWebValue, encodeCapnWebRejection } from "./capnweb.js";
import { decodeRpcValue } from "./codec.js";
import type {
	DurableObjectRpcContinuation,
	DurableObjectRpcContinuationStore,
} from "./continuations.js";
import {
	claimDurableObjectRpcHttpContinuation,
	decodeContinuation,
	durableObjectRpcRequestFailedError,
	type DurableObjectRpcHttpResult,
	type DurableObjectRpcHttpTarget,
} from "./http.js";

// A Durable Object RPC call whose envelope has no externals is one RivetKit action that carries the
// envelope's V8 bytes, so neither side runs a Cap'n Web session for it. It runs the same exchange
// as the Cap'n Web batch on the private RPC route (see http.ts), which still takes every call from
// a node that predates this action.
export const durableObjectRpcAction = "__openorange_rpc";

/**
 * The action's answer. An error is in Cap'n Web's encoding, as a batch carries it. A result with live
 * externals is claimed in a WebSocket session (`session`), and one that the answer cannot carry is
 * claimed in a Cap'n Web batch (`claim`).
 */
export type DurableObjectRpcActionReply =
	| readonly ["value", Uint8Array]
	| readonly ["error", string]
	| readonly ["session", DurableObjectRpcContinuation]
	| readonly ["claim", DurableObjectRpcContinuation]
	| readonly ["retired"];

/** The answer of a generation that runs no more calls (see registry.ts). It ran nothing. */
export const durableObjectRpcRetiredReply: DurableObjectRpcActionReply = ["retired"];

// The refusals after which the action is sent again, because they prove that the object ran
// nothing. Envoy refuses a request that reaches no admitted actor generation:
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/engine/sdks/rust/envoy-client/src/tunnel.rs#L513-L550
// and Orange's retired generation answers before it runs anything (see registry.ts).
const refusedBeforeDispatch: ReadonlySet<string> = new Set([
	"envoy.actor_generation_mismatch",
	"envoy.actor_not_found",
	// Engine 3.1.2+ answers this only when envoy refused the call before admission; a call the
	// actor received answers `guard.request_outcome_unknown` instead, which is not resent.
	// https://github.com/rivet-dev/rivet/blob/a3970853120b1f7ef6df5fe03b64b3ec5b9032cb/engine/packages/pegboard-gateway/src/http_tunnel.rs#L392-L415
	"guard.actor_stopped_while_waiting",
	generationRetiredError,
]);

// The gateway answers this when its wait for the actor to become ready ran out, before it opened
// the stream that carries the call, so the object ran nothing. That wait (45 s) is as long as the
// Engine keeps the actors of a node that died (its node_lost_threshold, 40 s, plus 5 s) before it
// starts them on another node, so the call goes through admission once more and reaches the actor
// there. That round resends only refusals made before dispatch, as the first does.
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/engine/packages/pegboard-gateway/src/lib.rs#L86-L93
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/engine/packages/pegboard-gateway/src/acquire.rs#L261-L273
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/engine/packages/pegboard/src/actor_machine/executor.rs#L2154-L2172
const actorNotReadyError = "guard.request_timeout";

// A node that predates the action refuses it with this before it runs anything.
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit-napi/src/napi_actor_events.rs#L456-L464
const missingActionError = "actor.action_not_found";

// An action's request and its answer are each one Engine message, and RivetKit caps the answer at
// the same size (see internal/rivetkit.ts). RivetKit sends a Uint8Array in base64 inside its CBOR,
// so bytes count 4/3 of their size, as in a batch. The rest is RivetKit's BARE and CBOR framing.
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit/src/common/encoding.ts#L303-L305
const actionFramingBytes = 1024;

function fitsActionMessage(bytes: number): boolean {
	return bytes + actionFramingBytes <= rivetEnvoyMessageBytes;
}

function base64Bytes(bytes: Uint8Array): number {
	return Math.ceil(bytes.byteLength / 3) * 4;
}

function requireActionBytes(value: unknown): Uint8Array {
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	throw new TypeError("Durable Object RPC action carried no V8 bytes");
}

/** Runs one call on the object, as the Cap'n Web batch route runs its exchange. */
export async function answerDurableObjectRpcAction(
	target: DurableObjectRpcHttpTarget,
	continuations: DurableObjectRpcContinuationStore,
	bytes: unknown,
): Promise<DurableObjectRpcActionReply> {
	let result: Awaited<ReturnType<DurableObjectRpcHttpTarget["exchange"]>>;
	try {
		result = await target.exchange({ externals: [], v8Serialized: requireActionBytes(bytes) });
	} catch (error) {
		const encoded = await encodeCapnWebRejection(error);
		if (encoded !== undefined && fitsActionMessage(Buffer.byteLength(encoded))) return ["error", encoded];
		// An error with a field that needs a session, or too large for the answer, is claimed in a
		// batch, which sends it as a batch sends a thrown error. The method does not run again.
		return ["claim", continuations.retainRejection(error)];
	}
	if (result.kind === "session") return ["session", result.continuation];
	const value = result.envelope.v8Serialized;
	if (fitsActionMessage(base64Bytes(value))) return ["value", value];
	// A value too large for the action's answer is claimed in a batch, so it gets what a batch call
	// gets: its own limit is Cap'n Web's 32 Mi UTF-16 code units in one message, with bytes in base64.
	return ["claim", continuations.retainForClaim(result.envelope)];
}

type ActionAnswer = { readonly reply: unknown } | { readonly error: unknown };

function rivetErrorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const group: unknown = Reflect.get(error, "group");
	const code: unknown = Reflect.get(error, "code");
	return typeof group === "string" && typeof code === "string" ? `${group}.${code}` : undefined;
}

function isRetiredReply(reply: unknown): boolean {
	return Array.isArray(reply) && reply[0] === durableObjectRpcRetiredReply[0];
}

// Rivet rejects an action with the status and `group.code` that it rejects a request with, so the
// caller gets the error that a batch gets. RivetKit wraps an aborted request in its own error, and
// the caller gets its signal's reason, as from fetch().
function actionFailure(error: unknown, signal: AbortSignal | undefined): unknown {
	if (signal?.aborted) return signal.reason;
	const code = rivetErrorCode(error);
	const status: unknown = error instanceof Error ? Reflect.get(error, "statusCode") : undefined;
	if (code === undefined || typeof status !== "number") return error;
	return durableObjectRpcRequestFailedError(status, STATUS_CODES[status] ?? "", code, true);
}

async function decodeActionReply(
	reply: unknown,
	handle: RivetActorHandle,
	signal: AbortSignal | undefined,
): Promise<DurableObjectRpcHttpResult> {
	if (Array.isArray(reply)) {
		switch (reply[0]) {
			case "value":
				return {
					kind: "value",
					value: decodeRpcValue({ externals: [], v8Serialized: requireActionBytes(reply[1]) }),
				};
			case "session":
				return { continuation: decodeContinuation(reply[1]), kind: "session" };
			case "claim":
				// The claim is sent once: the result lives only in the generation that answered, so a
				// claim sent again can only reach another one, which hides the first claim's error.
				// A failed claim is the caller's error, and its continuation expires on the object.
				return {
					kind: "value",
					value: await claimDurableObjectRpcHttpContinuation(
						`http://actor${durableObjectPrivateRoutes.rpcClaim}`,
						decodeContinuation(reply[1]),
						{ fetch: (request) => handle.fetch(request, { sendOnce: true }), signal },
					),
				};
			case "error":
				if (typeof reply[1] === "string") throw deserializeCapnWebValue(reply[1]);
				break;
			case "retired":
				throw durableObjectRpcRequestFailedError(503, STATUS_CODES[503] ?? "", generationRetiredError);
		}
	}
	throw new Error("Durable Object RPC action returned an invalid reply");
}

/**
 * Sends one call whose envelope has no externals as the object's RPC action. Undefined when the call
 * must go in a Cap'n Web batch instead: the object's node predates the action and ran nothing, or
 * the call is too large for an action, and the batch fails with Rivet's message limit.
 */
export async function sendDurableObjectRpcAction(
	handle: RivetActorHandle,
	v8Serialized: Uint8Array,
	signal: AbortSignal | undefined,
): Promise<DurableObjectRpcHttpResult | undefined> {
	if (!fitsActionMessage(base64Bytes(v8Serialized))) return undefined;
	signal?.throwIfAborted();
	// RivetKit and Orange's handle send the action once (`sendOnce`), so only the refusals that prove
	// that nothing ran send it again.
	const sendUntilAdmitted = () => retryDurableObjectAdmission<ActionAnswer>(
		async () => {
			try {
				return {
					reply: await handle.action({
						args: [v8Serialized],
						name: durableObjectRpcAction,
						sendOnce: true,
						signal,
					}),
				};
			} catch (error) {
				return { error };
			}
		},
		(answer) => {
			const code = "error" in answer
				? rivetErrorCode(answer.error)
				: isRetiredReply(answer.reply)
					? generationRetiredError
					: undefined;
			return code !== undefined && refusedBeforeDispatch.has(code) ? code : undefined;
		},
		async () => undefined,
		signal,
	);
	let answer = await sendUntilAdmitted();
	if ("error" in answer && rivetErrorCode(answer.error) === actorNotReadyError && signal?.aborted !== true) {
		answer = await sendUntilAdmitted();
	}
	if ("error" in answer) {
		if (rivetErrorCode(answer.error) === missingActionError) return undefined;
		throw actionFailure(answer.error, signal);
	}
	return await decodeActionReply(answer.reply, handle, signal);
}
