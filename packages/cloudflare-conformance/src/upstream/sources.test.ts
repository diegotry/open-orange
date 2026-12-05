import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { areaOf } from "./classify.js";
import { prepareUpstreamSources, type UpstreamPin } from "./sources.js";

const commit = "4756b99d9697dab382c60cafe52447135d6cef98";

test("lists each cell of a suite directory under an id that names its suite and area", async () => {
	const cache = await mkdtemp(join(tmpdir(), "oo-upstream-sources-"));
	try {
		const checkout = join(cache, `workerd-${commit}`);
		for (const file of [
			"src/workerd/workerd.capnp",
			"src/workerd/api/tests/blob-test.wd-test",
			"src/tests/streams/piping/piping-cpp.wd-test",
			"src/tests/streams/piping/piping-ts.wd-test",
			"src/tests/node/net/net-cpp.wd-test",
			"src/tests/events/eventsource/eventsource.wd-test",
			"src/tests/streams/piping/piping-modules.capnp",
		]) {
			await mkdir(dirname(join(checkout, file)), { recursive: true });
			await writeFile(join(checkout, file), "");
		}
		const pin: UpstreamPin = {
			cloudflareQuotaTests: {},
			commit,
			configSchema: "src/workerd/workerd.capnp",
			flagCells: {},
			localTestDirectories: [],
			notRunTests: {},
			notSupported: {},
			repository: "https://github.com/cloudflare/workerd.git",
			suiteDirectories: ["src/tests"],
			tag: "v1.20261123.1",
			testDirectories: ["src/workerd/api/tests"],
			tmpWriters: {},
			unguaranteedTests: {},
		};
		const { files } = await prepareUpstreamSources(pin, cache, cache);
		assert.deepEqual(
			files.map((file) => [file.id, areaOf(file.id), file.relativePath]),
			[
				["api-tests--blob-test", "Web platform", "src/workerd/api/tests/blob-test.wd-test"],
				["tests-events--eventsource", "Fetch, HTTP, sockets", "src/tests/events/eventsource/eventsource.wd-test"],
				["tests-node--net-cpp", "Node.js compat", "src/tests/node/net/net-cpp.wd-test"],
				["tests-streams--piping-cpp", "Streams", "src/tests/streams/piping/piping-cpp.wd-test"],
				["tests-streams--piping-ts", "Streams", "src/tests/streams/piping/piping-ts.wd-test"],
			],
		);
	} finally {
		await rm(cache, { force: true, recursive: true });
	}
});
