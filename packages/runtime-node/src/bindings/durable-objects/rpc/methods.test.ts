import assert from "node:assert/strict";
import test from "node:test";

import type { RivetActorHandle } from "../../../internal/rivetkit.js";
import {
	DurableObject,
	RpcStub,
	RpcTarget,
} from "../../../modules/cloudflare-workers/index.js";
import { createDurableObjectNamespace } from "../namespace.js";
import {
	createDurableObjectActorDefinitions,
	runningDurableObjectGeneration,
} from "../registry.js";
import {
	createDurableObjectMethodHandler,
	isDurableObjectReservedRpcMethod,
} from "./methods.js";
import { disposeDurableObjectGeneration } from "../state.js";
import {
	createLinkedTestWebSocketPair,
	type LinkedTestWebSocket,
} from "./test-websocket.js";
import {
	fakeRivetActorHandle,
	rivetActionNotFoundError,
	runtimeActorAction,
	runtimeActorRequest,
	runtimeActorWebSocket,
} from "../test-actor-handle.js";

class GreeterTarget extends RpcTarget {
	disposals = 0;

	ping(value: string): string {
		return `pong:${value}`;
	}

	[Symbol.dispose](): void {
		this.disposals += 1;
	}
}

class Counter extends DurableObject {
	count = 0;
	readonly greeter = new GreeterTarget();

	add(amount: number): { count: number } {
		this.count += amount;
		return { count: this.count };
	}

	async greet(name: string): Promise<string> {
		await Promise.resolve();
		return `hello ${name} at ${this.count}`;
	}

	fail(): never {
		throw new RangeError("deliberate method failure");
	}

	get summary(): { count: number } {
		return { count: this.count };
	}

	target(): GreeterTarget {
		return this.greeter;
	}

	targetGraph(): { first: GreeterTarget; repeated: GreeterTarget[] } {
		return { first: this.greeter, repeated: [this.greeter] };
	}

	async useCallback(callback: (value: string) => string): Promise<string> {
		return await callback("actor");
	}
}

test("routes lazy stub methods through the Rivet actor RPC endpoint", async () => {
	const registrations = createDurableObjectActorDefinitions({
		classes: new Map([["Counter", Counter]]),
		deploymentIdentity: "fixture:development",
	});
	const registration = registrations.values().next().value;
	assert.ok(registration);
	const generation = runningDurableObjectGeneration(
		await registration.definition.config.createVars(),
	);
	let resolutions = 0;
	const handle = fakeRivetActorHandle({
		action: ({ args, name }) => runtimeActorAction(registration.definition.config, generation, name, args),
		async fetch(request: Request): Promise<Response> {
			return runtimeActorRequest(registration.definition.config, generation, request);
		},
	});
	const namespace = createDurableObjectNamespace<Counter>({
		className: "Counter",
		deploymentIdentity: "fixture:development",
		resolveActor() {
			resolutions += 1;
			return handle;
		},
	});
	const stub = namespace.getByName("alice");
	const add = stub.add;

	assert.equal(resolutions, 0);
	const first = add(2);
	assert.equal(typeof Reflect.get(first, "then"), "function");
	assert.deepEqual(await first, { count: 2 });
	assert.deepEqual(await stub.add(3), { count: 5 });
	assert.equal(await stub.greet("Ada"), "hello Ada at 5");
	assert.equal(resolutions, 1);
	await assert.rejects(
		async () => await stub.fail(),
		(error: unknown) =>
			error instanceof Error &&
			error.name === "RangeError" &&
			error.message.includes("deliberate method failure"),
	);
	assert.equal(resolutions, 1);

	await disposeDurableObjectGeneration(generation);
});

// A call reaches the object as an RPC action, or, on a node without the action, in a Cap'n Web
// batch request. Rivet rejects either with the same `group.code`: a request gets it in a response,
// and an action gets it as the RivetKit error of that response.
type Transport = "action" | "batch";

function rivetError(group: string, code: string, status: number): Error {
	return Object.assign(new Error(`${group}.${code}`), { code, group, statusCode: status });
}

function rivetErrorResponse(group: string, code: string, status: number): Response {
	return Response.json(
		{ code, group, message: `${group}.${code}` },
		{ headers: { "x-rivet-error": `${group}.${code}` }, status },
	);
}

// A handle whose calls Rivet answers with `answer`, or with the object's own answer when it is undefined.
function answeringHandle(
	transport: Transport,
	answer: () => { group: string; code: string; status: number } | undefined,
	object: { action(name: string, args: readonly unknown[]): Promise<unknown>; fetch(request: Request): Promise<Response> },
): RivetActorHandle {
	if (transport === "action") {
		return fakeRivetActorHandle({
			async action({ args, name }) {
				const rejection = answer();
				if (rejection !== undefined) throw rivetError(rejection.group, rejection.code, rejection.status);
				return await object.action(name, args);
			},
		});
	}
	return fakeRivetActorHandle({
		action: async ({ name }) => {
			throw rivetActionNotFoundError(name);
		},
		async fetch(request) {
			const rejection = answer();
			if (rejection !== undefined) return rivetErrorResponse(rejection.group, rejection.code, rejection.status);
			return await object.fetch(request);
		},
	});
}

const unreachableObject = {
	action: async (): Promise<never> => assert.fail("the object ran the call"),
	fetch: async (): Promise<never> => assert.fail("the object ran the call"),
};

for (const transport of ["action", "batch"] as const) {
	const sentAs = transport === "action" ? "sent as an action" : "sent in a batch";

	test(`resends a stub call that envoy rejected before the object admitted it, ${sentAs}`, async () => {
		const registrations = createDurableObjectActorDefinitions({
			classes: new Map([["Counter", Counter]]),
			deploymentIdentity: "fixture:development",
		});
		const registration = registrations.values().next().value;
		assert.ok(registration);
		const config = registration.definition.config;
		const generation = runningDurableObjectGeneration(await config.createVars());
		// The first call reaches a generation that stopped after a reset, as when an
		// object restarts while the call is routed.
		const rejections = ["actor_generation_mismatch", "actor_not_found"];
		const handle = answeringHandle(
			transport,
			() => {
				const code = rejections.shift();
				return code === undefined ? undefined : { code, group: "envoy", status: 503 };
			},
			{
				action: (name, args) => runtimeActorAction(config, generation, name, args),
				fetch: async (request) => await runtimeActorRequest(config, generation, request),
			},
		);
		const namespace = createDurableObjectNamespace<Counter>({
			className: "Counter",
			deploymentIdentity: "fixture:development",
			resolveActor: () => handle,
		});
		const stub = namespace.getByName("alice");

		assert.deepEqual(await stub.add(2), { count: 2 });
		// The object ran the resent call once.
		assert.deepEqual(await stub.add(3), { count: 5 });

		await disposeDurableObjectGeneration(generation);
	});
}

// The action path's case is in action.test.ts, through Orange's RivetKit client.
test("does not resend a stub call that the object may have run, sent in a batch", async () => {
	const transport: Transport = "batch";
	let sends = 0;
	const unavailable = answeringHandle(
		transport,
		() => {
			sends += 1;
			return { code: "internal_error", group: "rivetkit", status: 500 };
		},
		unreachableObject,
	);
	const unavailableStub = createDurableObjectNamespace<Counter>({
		className: "Counter",
		deploymentIdentity: "fixture:development",
		resolveActor: () => unavailable,
	}).getByName("alice");

	await assert.rejects(
		async () => await unavailableStub.add(1),
		/RPC request failed: 500 .*\(rivetkit\.internal_error\)/,
	);
	assert.equal(sends, 1);

	// A generation that keeps rejecting the call fails it instead of holding the caller.
	const rejecting = answeringHandle(
		transport,
		() => ({ code: "actor_generation_mismatch", group: "envoy", status: 503 }),
		unreachableObject,
	);
	const rejectingStub = createDurableObjectNamespace<Counter>({
		className: "Counter",
		deploymentIdentity: "fixture:development",
		resolveActor: () => rejecting,
	}).getByName("bob");

	await assert.rejects(
		async () => await rejectingStub.add(1),
		/RPC request failed: 503 .*\(envoy\.actor_generation_mismatch\)/,
	);
});

test("supports RPC properties, callbacks, pipelining, and explicit capability lifetime", async () => {
	const registrations = createDurableObjectActorDefinitions({
		classes: new Map([["Counter", Counter]]),
		deploymentIdentity: "fixture:development",
	});
	const registration = registrations.values().next().value;
	assert.ok(registration);
	const generation = runningDurableObjectGeneration(
		await registration.definition.config.createVars(),
	);
	const clientSockets: LinkedTestWebSocket[] = [];
	const serverSockets: LinkedTestWebSocket[] = [];
	const handle = fakeRivetActorHandle({
		action: ({ args, name }) => runtimeActorAction(registration.definition.config, generation, name, args),
		async fetch(request: Request): Promise<Response> {
			return runtimeActorRequest(registration.definition.config, generation, request);
		},
		async webSocket(path: string) {
			const [client, server] = createLinkedTestWebSocketPair();
			await runtimeActorWebSocket(registration.definition.config, generation, path, server);
			clientSockets.push(client);
			serverSockets.push(server);
			return client;
		},
	});
	const namespace = createDurableObjectNamespace<Counter>({
		className: "Counter",
		deploymentIdentity: "fixture:development",
		resolveActor: () => handle,
	});
	const stub = namespace.getByName("alice");
	await stub.add(4);

	const summary = await stub.summary;
	assert.deepEqual(summary, { count: 4 });
	assert.equal(typeof summary[Symbol.dispose], "function");
	summary[Symbol.dispose]();
	assert.equal(
		await stub.useCallback((value) => `callback:${value}`),
		"callback:actor",
	);

	const pendingTarget = stub.target();
	assert.equal(Reflect.get(pendingTarget, "map"), undefined);
	assert.equal(await pendingTarget.ping("pipeline"), "pong:pipeline");
	const target = await pendingTarget;
	assert.equal(Reflect.get(target, "map"), undefined);
	assert.equal(Reflect.get(target, "onRpcBroken"), undefined);
	const duplicate = target.dup();
	target[Symbol.dispose]();
	assert.equal(await duplicate.ping("duplicate"), "pong:duplicate");
	duplicate[Symbol.dispose]();

	const pendingGraph = stub.targetGraph();
	assert.equal(await pendingGraph.first.ping("nested"), "pong:nested");
	const graph = await pendingGraph;
	assert.strictEqual(graph.first, graph.repeated[0]);
	const graphDuplicate = graph.first.dup();
	graph[Symbol.dispose]();
	assert.equal(
		await graphDuplicate.ping("nested duplicate"),
		"pong:nested duplicate",
	);
	graphDuplicate[Symbol.dispose]();
	for (const socket of serverSockets) await socket.flush();
	assert.ok(clientSockets.every((socket) => socket.readyState === 3));

	const instance = generation.instance;
	assert.ok(instance instanceof Counter);
	assert.equal(instance.greeter.disposals, 2);
	await disposeDurableObjectGeneration(generation);
});

test("rejects reserved, inherited Object, missing, and own-property RPC paths", async () => {
	const registrations = createDurableObjectActorDefinitions({
		classes: new Map([["Counter", Counter]]),
		deploymentIdentity: "fixture:development",
	});
	const registration = registrations.values().next().value;
	assert.ok(registration);
	const generation = runningDurableObjectGeneration(
		await registration.definition.config.createVars(),
	);
	const handler = createDurableObjectMethodHandler(generation);

	assert.equal(isDurableObjectReservedRpcMethod("alarm"), true);
	assert.equal(isDurableObjectReservedRpcMethod("toString"), true);
	assert.equal(isDurableObjectReservedRpcMethod("add"), false);
	await assert.rejects(
		handler({
			args: [],
			methodName: "alarm",
			operation: "call",
			order: { key: "reserved", sequence: 0 },
		}),
		/method alarm is reserved/,
	);
	await assert.rejects(
		handler({
			args: [],
			methodName: "toString",
			operation: "call",
			order: { key: "inherited", sequence: 0 },
		}),
		/method toString is reserved/,
	);
	await assert.rejects(
		handler({
			args: [],
			methodName: "missing",
			operation: "call",
			order: { key: "missing", sequence: 0 },
		}),
		/The RPC receiver does not implement the method "missing"\./,
	);
	await assert.rejects(
		handler({
			args: [],
			methodName: "count",
			operation: "call",
			order: { key: "own", sequence: 0 },
		}),
		/The RPC receiver does not implement the method "count"\./,
	);

	await disposeDurableObjectGeneration(generation);
});

test("exports Cloudflare-compatible RpcTarget and RpcStub constructors", async () => {
	const target = new GreeterTarget();
	const stub = new RpcStub(target);
	const callable = new RpcStub((value: string) => `callable:${value}`);

	assert.equal(await stub.ping("local"), "pong:local");
	assert.equal(await callable("local"), "callable:local");
	callable[Symbol.dispose]();
	stub[Symbol.dispose]();
	assert.equal(target.disposals, 1);
});
