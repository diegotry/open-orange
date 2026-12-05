import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { handleAsNodeRequest } from "../cloudflare-node/index.js";
import { createServer } from "./index.js";

const CHUNK = 256 * 1024;
const TOTAL = 16 * 1024 * 1024;
// The body stream holds at most its limit for the reader, and one write may cross it.
const MAX_AHEAD = 2 * CHUNK;

test("a node:http response streamed to a slow reader stays a bounded distance ahead of it", async () => {
	let written = 0;
	let refusedWrites = 0;
	let drains = 0;
	const server = createServer((_request, response) => {
		response.on("drain", () => drains++);
		void (async () => {
			while (written < TOTAL) {
				written += CHUNK;
				if (!response.write(Buffer.alloc(CHUNK, 0x61))) {
					refusedWrites++;
					await once(response, "drain");
				}
			}
			response.end();
		})();
	});
	server.listen(0);
	const address = server.address();
	assert.ok(address !== null && typeof address === "object");
	try {
		const response = await handleAsNodeRequest(address.port, new Request("http://x/"));
		assert.ok(response.body !== null);

		// The reader takes nothing for a while: the handler must stop writing.
		await sleep(50);
		assert.ok(written <= MAX_AHEAD, `the handler wrote ${written} bytes before any read`);

		let received = 0;
		let maxAhead = 0;
		const reader = response.body.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			received += value.byteLength;
			maxAhead = Math.max(maxAhead, written - received);
			// A slow reader.
			if (received % (4 * CHUNK) === 0) await sleep(1);
		}

		assert.equal(received, TOTAL, "every byte arrives");
		assert.ok(maxAhead <= MAX_AHEAD, `the handler got ${maxAhead} bytes ahead of the reader`);
		assert.ok(refusedWrites > 0, "write() reported backpressure");
		assert.equal(drains, refusedWrites, "every refused write is followed by 'drain'");
	} finally {
		server.close();
	}
});
