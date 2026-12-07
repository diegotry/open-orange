import assert from "node:assert/strict";
import test from "node:test";

import { createRivetActorClient, type RivetActorHandle } from "../../../internal/rivetkit.js";
import { DurableObject } from "../../../modules/cloudflare-workers/index.js";
import { createDurableObjectNamespace } from "../namespace.js";
import { createDurableObjectActorDefinitions, runningDurableObjectGeneration } from "../registry.js";
import { disposeDurableObjectGeneration, type DurableObjectGeneration } from "../state.js";
import {
	fakeRivetActorHandle,
	runtimeActorAction,
	runtimeActorRequest,
	runtimeActorWebSocket,
} from "../test-actor-handle.js";
import { startFakeRivetEngine } from "../test-rivet-engine.js";
import { durableObjectRpcAction } from "./action.js";
import { createLinkedTestWebSocketPair, type LinkedTestWebSocket } from "./test-websocket.js";

// Stands for the object's durable state, which moves with it from node to node.
let balance = 0;

const mebibyte = 1024 * 1024;
const loudReason = "€".repeat(12 * mebibyte);

class Ledger extends DurableObject {
	add(amount: number): { balance: number; at: Date; bytes: Uint8Array } {
		balance += amount;
		return { at: new Date(0), balance, bytes: new Uint8Array([1, 2, 3]) };
	}

	read(): number {
		return balance;
	}

	// A result over 24 MiB is over 32 MiB in RivetKit's base64.
	export(mebibytes: number): Uint8Array {
		balance += 1;
		return new Uint8Array(mebibytes * mebibyte).fill(7);
	}

	refuse(): never {
		throw Object.assign(new RangeError("out of range"), { code: "E_RANGE", detail: { limit: 3 } });
	}

	refuseWithBlob(): never {
		throw Object.assign(new RangeError("too large"), { code: "E_SIZE", detail: new Blob(["kept"]) });
	}

	refuseAfterWrite(): never {
		balance += 1;
		throw Object.assign(new RangeError("written, then refused"), { detail: new Blob(["kept"]) });
	}

	refuseDeeply(): never {
		let nested: Record<string, unknown> = {};
		for (let level = 0; level < 100_000; level += 1) nested = { nested };
		throw Object.assign(new RangeError("deeply nested"), { code: "E_DEEP", nested });
	}

	refuseWithGetter(): never {
		let reads = 0;
		const detail = {
			get value(): number {
				reads += 1;
				if (reads > 1) throw new Error("read twice");
				return 7;
			},
		};
		throw Object.assign(new RangeError("read once"), { blob: new Blob(["kept"]), detail });
	}

	refuseWithDate(): never {
		let calls = 0;
		const at = new Date(0);
		at.getTime = (): number => {
			calls += 1;
			if (calls > 1) throw new Error("called twice");
			return 0;
		};
		throw Object.assign(new RangeError("dated"), { at, blob: new Blob(["kept"]) });
	}

	// Cap'n Web refuses a null-prototype object and converts it to a string for its error message.
	// The padding makes the error too large for the action's answer, so the caller claims it.
	refuseWithNullPrototype(): never {
		const state = { count: 0 };
		const odd = Object.assign(Object.create(null) as object, {
			[Symbol.toPrimitive]: (): string => {
				state.count += 1;
				return "odd";
			},
		});
		throw Object.assign(new RangeError("coerced"), { odd, state, padding: "€".repeat(12 * 1024 * 1024) });
	}

	// The reason is over 32 MiB in UTF-8, the action's answer, and under Cap'n Web's 32 Mi UTF-16
	// code units, a batch message.
	abortLoudly(): void {
		this.ctx.abort(loudReason);
	}

	refuseWithFunction(): never {
		// A Worker can throw any value.
		throw { reason: "not allowed", retry: () => "retried" };
	}
}

type NodeVersion = "current" | "previous";

const registration = createDurableObjectActorDefinitions({
	classes: new Map([["Ledger", Ledger]]),
	deploymentIdentity: "mixed-versions:development",
}).values().next().value;
assert.ok(registration);
const currentNode = registration.definition.config;
// A node on the previous version has the same private routes and no RPC action.
const previousNode = {
	...currentNode,
	actions: Object.fromEntries(
		Object.entries(currentNode.actions).filter(([name]) => name !== durableObjectRpcAction),
	),
};

interface ObjectHost {
	generation: DurableObjectGeneration;
	version: NodeVersion;
	/** False when the runner takes no Cap'n Web batch, so only the action reaches the object. */
	batch: boolean;
}

async function startObject(version: NodeVersion, batch = true): Promise<ObjectHost> {
	return {
		batch,
		generation: runningDurableObjectGeneration(await currentNode.createVars()),
		version,
	};
}

// A handle that Rivet routes to wherever the object runs now, as it routes by actor ID.
function routedHandle(host: () => ObjectHost): { handle: RivetActorHandle; sockets: LinkedTestWebSocket[] } {
	const sockets: LinkedTestWebSocket[] = [];
	const node = () => (host().version === "current" ? currentNode : previousNode);
	const handle = fakeRivetActorHandle({
		action: ({ args, name }) => runtimeActorAction(node(), host().generation, name, args),
		async fetch(request) {
			if (!host().batch) throw new Error("This runner takes no Cap'n Web batch");
			return await runtimeActorRequest(node(), host().generation, request);
		},
		async webSocket(path) {
			const [client, server] = createLinkedTestWebSocketPair();
			await runtimeActorWebSocket(node(), host().generation, path, server);
			sockets.push(client, server);
			return client;
		},
	});
	return { handle, sockets };
}

function ledgerNamespace(handle: RivetActorHandle) {
	return createDurableObjectNamespace<Ledger>({
		className: "Ledger",
		deploymentIdentity: "mixed-versions:development",
		resolveActor: () => handle,
	});
}

async function closeSockets(sockets: readonly LinkedTestWebSocket[]): Promise<void> {
	for (const socket of sockets) await socket.flush();
	for (const socket of sockets) if (socket.readyState < 2) socket.close(1000, "test done");
	for (const socket of sockets) await socket.flush();
}

for (const version of ["current", "previous"] as const) {
	test(`calls to an object on the ${version} version return their values and run once each`, async () => {
		balance = 0;
		const host = await startObject(version);
		const { handle, sockets } = routedHandle(() => host);
		const stub = ledgerNamespace(handle).getByName(`values-${version}`);
		try {
			assert.deepEqual(await stub.add(2), { at: new Date(0), balance: 2, bytes: new Uint8Array([1, 2, 3]) });
			assert.deepEqual(await stub.add(3), { at: new Date(0), balance: 5, bytes: new Uint8Array([1, 2, 3]) });
			assert.equal(balance, 5);
		} finally {
			await closeSockets(sockets);
			await disposeDurableObjectGeneration(host.generation);
		}
	});

	test(`errors thrown by an object on the ${version} version arrive as a Cap'n Web batch delivers them, and the stub stays usable`, async () => {
		balance = 0;
		const host = await startObject(version);
		const { handle, sockets } = routedHandle(() => host);
		const stub = ledgerNamespace(handle).getByName(`errors-${version}`);
		try {
			await assert.rejects(async () => await stub.refuse(), (error: unknown) => {
				assert.ok(error instanceof RangeError);
				assert.equal(error.message, "out of range");
				assert.equal(Reflect.get(error, "code"), "E_RANGE");
				assert.deepEqual(Reflect.get(error, "detail"), { limit: 3 });
				assert.equal(Reflect.get(error, "remote"), true);
				return true;
			});
			assert.equal((await stub.add(1)).balance, 1);
		} finally {
			await closeSockets(sockets);
			await disposeDurableObjectGeneration(host.generation);
		}
	});
}

// Cap'n Web sends a Blob or a function in a thrown value only in a session, and disposes a
// rejection's payload, so a batch delivers the field as a disposed stub. The action path delivers
// what the batch delivers.
test("a thrown value with a Blob or a function in it fails the caller as a Cap'n Web batch does", async () => {
	const outcomes: unknown[] = [];
	for (const version of ["current", "previous"] as const) {
		const host = await startObject(version);
		const { handle, sockets } = routedHandle(() => host);
		const stub = ledgerNamespace(handle).getByName(`session-fields-${version}`);
		try {
			const blob = await settle(async () => await stub.refuseWithBlob());
			assert.ok(blob instanceof RangeError);
			assert.equal(blob.message, "too large");
			assert.equal(Reflect.get(blob, "code"), "E_SIZE");
			assert.ok(Object.hasOwn(blob, "detail"));
			const thrown = await settle(async () => await stub.refuseWithFunction());
			assert.ok(thrown instanceof Error);
			assert.equal(thrown.name, "Error");
			assert.equal(thrown.message, "Can't serialize RPC stubs in this context.");
			outcomes.push({
				blobDetail: typeof Reflect.get(blob, "detail"),
				stubAfterwards: describe(await settle(async () => await stub.read())),
			});
		} finally {
			await closeSockets(sockets);
			await disposeDurableObjectGeneration(host.generation);
		}
	}
	assert.deepEqual(outcomes[0], outcomes[1]);
});

function describe(outcome: unknown): unknown {
	return outcome instanceof Error ? `${outcome.name}: ${outcome.message}` : outcome;
}

async function settle(call: () => Promise<unknown>): Promise<unknown> {
	try {
		return await call();
	} catch (error) {
		return error;
	}
}

// A batch reads a getter in a thrown error once. The action path reads it once too.
test("a getter in a thrown error is read once, as from a batch", async () => {
	for (const version of ["current", "previous"] as const) {
		const host = await startObject(version);
		const { handle, sockets } = routedHandle(() => host);
		const stub = ledgerNamespace(handle).getByName(`getter-${version}`);
		try {
			const error = await settle(async () => await stub.refuseWithGetter());
			assert.ok(error instanceof RangeError, version);
			assert.equal(error.message, "read once");
			assert.deepEqual(Reflect.get(error, "detail"), { value: 7 }, version);
		} finally {
			await closeSockets(sockets);
			await disposeDurableObjectGeneration(host.generation);
		}
	}
});

// Cap'n Web calls a Date's getTime() to encode it. A batch calls it once, and so does the action path.
test("a Date in a thrown error reaches the caller, as from a batch", async () => {
	for (const version of ["current", "previous"] as const) {
		const host = await startObject(version);
		const { handle, sockets } = routedHandle(() => host);
		const stub = ledgerNamespace(handle).getByName(`date-${version}`);
		try {
			const error = await settle(async () => await stub.refuseWithDate());
			assert.ok(error instanceof RangeError, version);
			assert.equal(error.message, "dated");
			const at: unknown = Reflect.get(error, "at");
			assert.ok(at instanceof Date, version);
			assert.equal(at.getTime(), 0);
		} finally {
			await closeSockets(sockets);
			await disposeDurableObjectGeneration(host.generation);
		}
	}
});

// Converting the null-prototype field runs its code. A batch converts it once, and so does the
// action path, so the caller sees the count the batch would send.
test("a null-prototype field in a large thrown error runs its code once, as from a batch", async () => {
	for (const version of ["current", "previous"] as const) {
		const host = await startObject(version);
		const { handle, sockets } = routedHandle(() => host);
		const stub = ledgerNamespace(handle).getByName(`null-prototype-${version}`);
		try {
			const error = await settle(async () => await stub.refuseWithNullPrototype());
			assert.ok(error instanceof RangeError, version);
			assert.equal(error.message, "coerced");
			assert.deepEqual(Reflect.get(error, "state"), { count: 1 }, version);
		} finally {
			await closeSockets(sockets);
			await disposeDurableObjectGeneration(host.generation);
		}
	}
});

test("a ctx.abort() error too large for an action's answer reaches the caller with its message", async () => {
	for (const version of ["current", "previous"] as const) {
		const host = await startObject(version);
		const { handle, sockets } = routedHandle(() => host);
		const stub = ledgerNamespace(handle).getByName(`loud-abort-${version}`);
		try {
			const error = await settle(async () => await stub.abortLoudly());
			assert.ok(error instanceof Error, version);
			assert.equal(error.message === loudReason, true, `${version}: ${error.message.slice(0, 200)}`);
			assert.equal(Reflect.get(error, "durableObjectReset"), true);
		} finally {
			await closeSockets(sockets);
			await disposeDurableObjectGeneration(host.generation);
		}
	}
});

// Cap'n Web encodes at most 256 levels and leaves a deeper field out of a thrown error.
test("an error with a field nested past Cap'n Web's depth limit arrives without that field, as from a batch", async () => {
	for (const version of ["current", "previous"] as const) {
		const host = await startObject(version);
		const { handle, sockets } = routedHandle(() => host);
		const stub = ledgerNamespace(handle).getByName(`deep-${version}`);
		try {
			const error = await settle(async () => await stub.refuseDeeply());
			assert.ok(error instanceof RangeError, version);
			assert.equal(error.message, "deeply nested");
			assert.equal(Reflect.get(error, "code"), "E_DEEP");
			assert.equal(Object.hasOwn(error, "nested"), false);
			assert.equal(await stub.read(), balance);
		} finally {
			await closeSockets(sockets);
			await disposeDurableObjectGeneration(host.generation);
		}
	}
});

// RivetKit's answer to an action and Cap'n Web's batch message both carry about 32 MiB, with bytes in
// base64, so a result over about 24 MiB fits neither. The action path hands such a result to a batch.
test("a large result reaches the caller as a Cap'n Web batch delivers it, and the method runs once", async () => {
	const outcomes: unknown[] = [];
	for (const version of ["current", "previous"] as const) {
		balance = 0;
		const host = await startObject(version);
		const { handle, sockets } = routedHandle(() => host);
		const stub = ledgerNamespace(handle).getByName(`large-${version}`);
		try {
			const fits = await stub.export(23);
			assert.ok(fits instanceof Uint8Array);
			assert.equal(fits.byteLength, 23 * mebibyte);
			assert.ok(fits.every((byte) => byte === 7));
			const tooLarge = await settle(async () => await stub.export(25));
			outcomes.push({ runs: balance, tooLarge: describe(tooLarge) });
		} finally {
			await closeSockets(sockets);
			await disposeDurableObjectGeneration(host.generation);
		}
	}
	assert.deepEqual(outcomes[0], {
		runs: 2,
		tooLarge: "TypeError: Incoming message exceeds maximum size of 33554432 UTF-16 code units.",
	});
	assert.deepEqual(outcomes[0], outcomes[1]);
});

// In a rolling deploy, an object moves between a runner on this version, which here takes only the
// action, and a runner on the previous version, which has no action.
test("an object that moves between runners of both versions in a rollout runs each call exactly once", async () => {
	balance = 0;
	let host = await startObject("current", false);
	const { handle, sockets } = routedHandle(() => host);
	const namespace = ledgerNamespace(handle);
	const stub = namespace.getByName("moving");
	const move = async (version: NodeVersion): Promise<void> => {
		const previous = host;
		host = await startObject(version, version === "previous");
		await disposeDurableObjectGeneration(previous.generation);
	};
	try {
		assert.equal((await stub.add(1)).balance, 1);
		await move("previous");
		assert.equal((await stub.add(1)).balance, 2);
		assert.equal((await namespace.getByName("moving").add(1)).balance, 3);
		await move("current");
		assert.equal((await stub.add(1)).balance, 4);
		assert.equal(await namespace.getByName("moving").read(), 4);
	} finally {
		await closeSockets(sockets);
		await disposeDurableObjectGeneration(host.generation);
	}
});

// Orange's RivetKit client against a local Engine that answers each action of one object.
async function withEngine(
	answer: (generation: DurableObjectGeneration, args: unknown[], sent: number) => Promise<unknown>,
	run: (namespace: ReturnType<typeof ledgerNamespace>) => Promise<void>,
	answerRaw?: (generation: DurableObjectGeneration, request: Request, sent: number) => Promise<Response>,
): Promise<void> {
	const generation = runningDurableObjectGeneration(await currentNode.createVars());
	const engine = await startFakeRivetEngine(
		async (name, args) => {
			assert.equal(name, durableObjectRpcAction);
			return await answer(generation, args, engine.actionRequests);
		},
		answerRaw === undefined ? undefined : async (request) => await answerRaw(generation, request, engine.rawRequests),
	);
	const client = createRivetActorClient({ endpoint: engine.endpoint, namespace: "fixture" });
	try {
		await run(ledgerNamespace(client.getOrCreate("ledger", ["fixture"])));
	} finally {
		await client.dispose();
		await engine.close();
		await disposeDurableObjectGeneration(generation);
	}
}

// These answers can come after the method ran: RivetKit lost the reply, or the gateway saw the actor
// stop, or its node's connection end, before the reply's headers. Sending the call again on a fresh
// runner would run it twice.
for (const lost of [
	{ code: "dropped_reply", group: "actor", status: 500 },
	{ code: "request_outcome_unknown", group: "guard", status: 409 },
]) {
	test(`a call whose method ran and whose answer was ${lost.group}.${lost.code} fails as retryable, and is not sent again`, async () => {
		balance = 0;
		await withEngine(
			async (generation, args, sent) => {
				const reply = await runtimeActorAction(currentNode, generation, durableObjectRpcAction, args);
				return sent === 1 ? lost : reply;
			},
			async (namespace) => {
				const failure = await settle(async () => await namespace.getByName("lost-reply").add(1));
				assert.ok(failure instanceof Error);
				assert.match(failure.message, new RegExp(`^RPC request failed: ${lost.status} .*\\(${lost.group}\\.${lost.code}\\)$`));
				// As workerd marks a call whose connection to the object was lost.
				assert.equal(Reflect.get(failure, "retryable"), true);
				assert.equal(await namespace.getByName("lost-reply").read(), 1);
			},
		);
	});
}

// A claim runs in the generation that answered the call. Sent again, it could only reach the next
// generation, which would hide this error behind a missing continuation.
for (const lost of [
	{ code: "dropped_reply", group: "actor", status: 500 },
	{ code: "actor_stopped_while_waiting", group: "guard", status: 503 },
]) {
	test(`a claim whose answer was ${lost.group}.${lost.code} fails as retryable, and the method ran once`, async () => {
		balance = 0;
		await withEngine(
			async (generation, args) => await runtimeActorAction(currentNode, generation, durableObjectRpcAction, args),
			async (namespace) => {
				const failure = await settle(async () => await namespace.getByName("lost-claim").refuseAfterWrite());
				assert.ok(failure instanceof Error);
				assert.match(failure.message, new RegExp(`^RPC request failed: ${lost.status} .*\\(${lost.group}\\.${lost.code}\\)$`));
				assert.equal(Reflect.get(failure, "retryable"), true);
				assert.equal(await namespace.getByName("lost-claim").read(), 1);
			},
			// The first claim runs and loses its answer. A claim sent again reaches the object, which no
			// longer holds the result, and fails with another error.
			async (generation, request, sent) => {
				const answer = await runtimeActorRequest(currentNode, generation, request);
				if (sent > 1) return answer;
				return Response.json(
					{ code: lost.code, group: lost.group, message: `${lost.group}.${lost.code}` },
					{ headers: { "x-rivet-error": `${lost.group}.${lost.code}` }, status: lost.status },
				);
			},
		);
	});
}

// Engine 3.1.2+ answers guard.actor_stopped_while_waiting only when envoy refused the call before
// admission, as at a draining node.
test("a call refused before its object took it, as at a draining node, runs once on the next generation", async () => {
	balance = 0;
	await withEngine(
		async (generation, args, sent) =>
			sent === 1
				? { code: "actor_stopped_while_waiting", group: "guard", status: 503 }
				: await runtimeActorAction(currentNode, generation, durableObjectRpcAction, args),
		async (namespace) => {
			assert.equal((await namespace.getByName("refused-at-drain").add(1)).balance, 1);
			assert.equal(await namespace.getByName("refused-at-drain").read(), 1);
		},
	);
});

// The gateway answers guard.request_timeout when its object did not become ready in time, before the
// call reaches it, as while the Engine waits out a node that died with the object on it.
test("a call that timed out waiting for its object on a dead node runs once on the next node", async () => {
	balance = 0;
	await withEngine(
		async (generation, args, sent) =>
			sent === 1
				? { code: "request_timeout", group: "guard", status: 504 }
				: await runtimeActorAction(currentNode, generation, durableObjectRpcAction, args),
		async (namespace) => {
			assert.equal((await namespace.getByName("moved-from-dead-node").add(1)).balance, 1);
			assert.equal(await namespace.getByName("moved-from-dead-node").read(), 1);
		},
	);
});

test("a call whose object stays unready fails with the gateway timeout, and its method never ran", async () => {
	balance = 0;
	let ready = false;
	await withEngine(
		async (generation, args) =>
			ready
				? await runtimeActorAction(currentNode, generation, durableObjectRpcAction, args)
				: { code: "request_timeout", group: "guard", status: 504 },
		async (namespace) => {
			await assert.rejects(
				async () => await namespace.getByName("never-ready").add(1),
				/RPC request failed: 504 .*\(guard\.request_timeout\)/,
			);
			ready = true;
			assert.equal(await namespace.getByName("never-ready").read(), 0);
		},
	);
});

// RivetKit's own client would send the call again on this gateway error, after the method ran.
test("a gateway timeout of a call whose method ran reaches the caller, and the method ran once", async () => {
	balance = 0;
	await withEngine(
		async (generation, args, sent) => {
			const reply = await runtimeActorAction(currentNode, generation, durableObjectRpcAction, args);
			return sent === 1 ? { code: "tunnel_message_timeout", group: "guard", status: 504 } : reply;
		},
		async (namespace) => {
			await assert.rejects(
				async () => await namespace.getByName("timed-out").add(1),
				/RPC request failed: 504 .*\(guard\.tunnel_message_timeout\)/,
			);
			assert.equal(await namespace.getByName("timed-out").read(), 1);
		},
	);
});
