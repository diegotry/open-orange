import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startOrangeDev, stopProjectEngines } from "../harness/orange-dev.js";

// A Response built without a statusText reads "" in the Worker that built it. A Worker that gets
// it through stub.fetch() or a service binding reads the HTTP reason phrase instead.
// Expected values are `wrangler dev` 4.168.0's output (workerd 1.20261123.1) for the same Worker.
const worker = `import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

function respond(kind) {
	if (kind === "/ws") {
		const pair = new WebSocketPair();
		pair[1].accept();
		return new Response(null, { status: 101, webSocket: pair[0] });
	}
	if (kind === "/404") return new Response("x", { status: 404 });
	if (kind === "/599") return new Response("x", { status: 599 });
	if (kind === "/custom") return new Response("x", { statusText: "Custom" });
	return new Response("x");
}

export class Obj extends DurableObject {
	fetch(request) {
		return respond(new URL(request.url).pathname);
	}
}

export class Svc extends WorkerEntrypoint {
	fetch(request) {
		return respond(new URL(request.url).pathname);
	}
}

export default {
	async fetch(request, env) {
		const stub = env.OBJ.get(env.OBJ.idFromName("a"));
		const seen = { local: {}, stub: {}, service: {} };
		for (const kind of ["/ws", "/plain", "/404", "/599", "/custom"]) {
			const init = kind === "/ws" ? { headers: { Upgrade: "websocket" } } : {};
			const local = respond(kind);
			seen.local[kind] = local.statusText;
			for (const [name, target] of [["stub", stub], ["service", env.SVC]]) {
				const response = await target.fetch("http://target" + kind, init);
				seen[name][kind] = response.statusText;
				if (response.webSocket !== null) {
					response.webSocket.accept();
					response.webSocket.close();
				}
			}
		}
		return Response.json(seen);
	},
};
`;

test("a Response's statusText is empty where it is built and the reason phrase after stub.fetch() or a service binding", { timeout: 180_000 }, async () => {
	const directory = await mkdtemp(join(tmpdir(), "orange-status-text-"));
	try {
		await writeFile(join(directory, "worker.js"), worker);
		await writeFile(
			join(directory, "wrangler.json"),
			JSON.stringify({
				compatibility_date: "2026-09-03",
				durable_objects: { bindings: [{ class_name: "Obj", name: "OBJ" }] },
				main: "worker.js",
				migrations: [{ new_sqlite_classes: ["Obj"], tag: "v1" }],
				name: "status-text",
				services: [{ binding: "SVC", entrypoint: "Svc", service: "status-text" }],
			}),
		);
		const dev = await startOrangeDev(directory, "wrangler.json");
		try {
			const response = await fetch(dev.origin);
			assert.equal(response.status, 200, dev.output());
			const received = {
				"/ws": "Switching Protocols",
				"/plain": "OK",
				"/404": "Not Found",
				"/599": "Server Error",
				"/custom": "Custom",
			};
			assert.deepEqual(await response.json(), {
				local: { "/ws": "", "/plain": "", "/404": "", "/599": "", "/custom": "Custom" },
				service: received,
				stub: received,
			});
		} finally {
			await dev.close();
		}
	} finally {
		await stopProjectEngines(directory);
		await rm(directory, { force: true, recursive: true });
	}
});
