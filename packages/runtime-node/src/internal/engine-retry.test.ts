import assert from "node:assert/strict";
import { once } from "node:events";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { test } from "node:test";

import { DurableObjectStubLifecycle } from "../bindings/durable-objects/ordering.js";
import { connectDirectlyToRivetEngine, workerFetchDispatcher } from "./worker-fetch-dispatcher.js";

// The Engine may have read a request whose connection broke after it was sent, so the call is not
// sent again, and the caller gets an error with `retryable` set, as on Cloudflare.
// https://developers.cloudflare.com/durable-objects/best-practices/error-handling/
test("a call through a stub whose Engine connection breaks after the request is sent is sent once, and fails with retryable: true", async () => {
	let requests = 0;
	const sockets = new Set<Socket>();
	const engine = createServer((socket) => {
		sockets.add(socket);
		socket.once("data", () => {
			requests++;
			socket.destroy();
		});
	});
	engine.listen(0, "127.0.0.1");
	await once(engine, "listening");
	const origin = `http://127.0.0.1:${(engine.address() as AddressInfo).port}`;
	const disposed = new AbortController();
	connectDirectlyToRivetEngine(origin, disposed.signal);
	try {
		const call = new DurableObjectStubLifecycle().start(async () => {
			const response = await workerFetchDispatcher().request({ body: "call", method: "POST", origin, path: "/" });
			return await response.body.text();
		});
		const error = await call.promise.then(
			() => assert.fail("the call succeeded"),
			(error: unknown) => error,
		);
		assert.equal(Reflect.get(error as object, "retryable"), true);
		assert.equal(requests, 1);
	} finally {
		disposed.abort();
		for (const socket of sockets) socket.destroy();
		engine.close();
	}
});
