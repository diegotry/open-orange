import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startOrangeDev, stopProjectEngines } from "../harness/orange-dev.js";

// Expected values are `wrangler dev` 4.168.0's output (workerd 1.20261123.1) for the same Worker.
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
		seen.ping = await env.OBJ.get(env.OBJ.idFromName("a")).ping();
		return Response.json(seen);
	},
};
`;

test("a Worker imports retryable() from cloudflare:durable-objects, and it rejects anything but functions", { timeout: 180_000 }, async () => {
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
				mixed: rejected,
				null: rejected,
				number: rejected,
				onHibernate: "undefined",
				ping: "pong",
			});
		} finally {
			await dev.close();
		}
	} finally {
		await stopProjectEngines(directory);
		await rm(directory, { force: true, recursive: true });
	}
});
