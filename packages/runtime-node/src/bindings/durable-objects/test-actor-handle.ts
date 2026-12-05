import { Buffer } from "node:buffer";

import type { RivetActorHandle, RivetWebSocket } from "../../internal/rivetkit.js";

// Builds a RivetKit actor handle for tests. Methods a test does not pass reject.
export function fakeRivetActorHandle(methods: Partial<RivetActorHandle> = {}): RivetActorHandle {
	const unused = (name: string) => async (): Promise<never> => {
		throw new Error(`The test actor handle does not implement ${name}()`);
	};
	return {
		action: methods.action ?? unused("action"),
		fetch: methods.fetch ?? unused("fetch"),
		webSocket: methods.webSocket ?? unused("webSocket"),
	};
}

const testActorId = "test-actor";

interface TestActorConfig {
	onRequest(context: { actorId: string; vars: unknown }, request: Request): Response | Promise<Response>;
	onWebSocket(
		context: { actorId: string; request: Request; vars: unknown },
		webSocket: RivetWebSocket,
	): void | Promise<void>;
}

/** Sends a request to an actor definition the way the Orange runtime does. */
export function runtimeActorRequest(
	config: Pick<TestActorConfig, "onRequest">,
	vars: unknown,
	request: Request,
): Response | Promise<Response> {
	return config.onRequest({ actorId: testActorId, vars }, request);
}

/** The error that RivetKit's client throws when the actor's node has no action with the name. */
export function rivetActionNotFoundError(name: string): Error {
	return Object.assign(new Error(`Action \`${name}\` was not found.`), {
		code: "action_not_found",
		group: "actor",
		statusCode: 404,
	});
}

/**
 * Calls an actor definition's action the way RivetKit does: by name, with its arguments. An error
 * that the action throws reaches the caller as RivetKit's internal error, without its message.
 */
export async function runtimeActorAction(
	config: { readonly actions: Readonly<Record<string, unknown>> },
	vars: unknown,
	name: string,
	args: readonly unknown[],
): Promise<unknown> {
	const action = config.actions[name];
	if (typeof action !== "function") throw rivetActionNotFoundError(name);
	let answer: unknown;
	try {
		answer = await Reflect.apply(action, undefined, [{ actorId: testActorId, vars }, ...args]);
	} catch {
		throw Object.assign(new Error("An internal error occurred"), {
			code: "internal_error",
			group: "rivetkit",
			statusCode: 500,
		});
	}
	// RivetKit refuses an answer over its outgoing limit, after the action ran.
	if (rivetKitAnswerBytes(answer) > rivetKitAnswerLimitBytes) {
		throw Object.assign(new Error("Outgoing message too long"), {
			code: "outgoing_too_long",
			group: "message",
			statusCode: 400,
		});
	}
	return answer;
}

// Orange sets RivetKit's `maxOutgoingMessageSize` to 32 MiB, and RivetKit's CBOR carries a
// Uint8Array in base64.
const rivetKitAnswerLimitBytes = 32 * 1024 * 1024;

function rivetKitAnswerBytes(value: unknown): number {
	if (value instanceof Uint8Array) return Math.ceil(value.byteLength / 3) * 4;
	if (typeof value === "string") return Buffer.byteLength(value);
	if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + rivetKitAnswerBytes(item), 0);
	return JSON.stringify(value ?? null).length;
}

/** Opens a WebSocket on an actor definition the way the Orange runtime does. */
export async function runtimeActorWebSocket(
	config: TestActorConfig,
	vars: unknown,
	path: string,
	webSocket: RivetWebSocket,
): Promise<void> {
	await config.onWebSocket(
		{ actorId: testActorId, request: new Request(`http://actor/websocket${path}`), vars },
		webSocket,
	);
}
