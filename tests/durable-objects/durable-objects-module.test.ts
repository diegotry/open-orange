import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startOrangeDev, stopProjectEngines } from "../harness/orange-dev.js";

// Expected values are `wrangler dev` 4.168.0's output (workerd 1.20261123.1) for the same Worker.
// The `retry` errors are workerd's messages at d7fcb3b07fe1546eca665bb1cae04f2c65a49b2e.
// https://github.com/cloudflare/workerd/blob/d7fcb3b07fe1546eca665bb1cae04f2c65a49b2e/src/workerd/api/actor.c%2B%2B#L28-L44
const worker = `import { DurableObject } from "cloudflare:workers";
import * as durableObjects from "cloudflare:durable-objects";
import { retryable } from "cloudflare:durable-objects";

export class Obj extends DurableObject {
	static {
		retryable(this.prototype.ping);
	}
	ping() {
		return "pong";
	}
}

export default {
	async fetch(request, env) {
		const seen = {
			exports: Object.keys(durableObjects).sort(),
			onHibernate: typeof durableObjects.onHibernate,
			functions: String(retryable(() => 1, function named() {})),
		};
		for (const [name, args] of [["number", [1]], ["mixed", [() => 1, "x"]], ["null", [null]]]) {
			try {
				retryable(...args);
				seen[name] = "accepted";
			} catch (error) {
				seen[name] = error.name + ": " + error.message;
			}
		}
		for (const [name, retry] of [["maxRetries", { maxRetries: 11 }], ["timeoutMs", { timeoutMs: "1000" }]]) {
			try {
				env.OBJ.getByName("a", { retry });
				seen[name] = "accepted";
			} catch (error) {
				seen[name] = error.name + ": " + error.message;
			}
		}
		seen.ping = await env.OBJ.get(env.OBJ.idFromName("a")).ping();
		return Response.json(seen);
	},
};
`;

test("a Worker imports retryable() from cloudflare:durable-objects, and retryable() and get()'s retry option reject what workerd rejects", { timeout: 180_000 }, async () => {
	const directory = await mkdtemp(join(tmpdir(), "orange-durable-objects-module-"));
	try {
		await writeFile(join(directory, "worker.js"), worker);
		await writeFile(
			join(directory, "wrangler.json"),
			JSON.stringify({
				compatibility_date: "2026-09-03",
				durable_objects: { bindings: [{ class_name: "Obj", name: "OBJ" }] },
				main: "worker.js",
				migrations: [{ new_sqlite_classes: ["Obj"], tag: "v1" }],
				name: "durable-objects-module",
			}),
		);
		const dev = await startOrangeDev(directory, "wrangler.json");
		try {
			const response = await fetch(dev.origin);
			assert.equal(response.status, 200, dev.output());
			const rejected = "TypeError: retryable() accepts only functions.";
			assert.deepEqual(await response.json(), {
				exports: ["onHibernate", "retryable"],
				functions: "undefined",
				maxRetries: "RangeError: retry.maxRetries must be an integer between 0 and 10",
				mixed: rejected,
				null: rejected,
				number: rejected,
				onHibernate: "undefined",
				ping: "pong",
				timeoutMs:
					"TypeError: Incorrect type for the 'timeoutMs' field on 'RetryOptions': the provided value is not of type 'number'.",
			});
		} finally {
			await dev.close();
		}
	} finally {
		await stopProjectEngines(directory);
		await rm(directory, { force: true, recursive: true });
	}
});
