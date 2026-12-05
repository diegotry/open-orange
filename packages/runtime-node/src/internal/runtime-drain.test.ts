import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import { test } from "node:test";

import { RuntimeDrain } from "./runtime-drain.js";

test("a stop signal between pipelined requests on one connection answers each of them, then closes the connection", async () => {
	const waiting: ServerResponse[] = [];
	let arrived = (): void => undefined;
	const server = createServer((_incoming, outgoing) => {
		drain.admit(outgoing);
		waiting.push(outgoing);
		arrived();
	});
	const drain = new RuntimeDrain(() => server.closeIdleConnections());
	const requests = (count: number): Promise<void> =>
		new Promise((resolveRequests) => {
			arrived = () => {
				if (waiting.length >= count) resolveRequests();
			};
			arrived();
		});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
	try {
		let received = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => (received += chunk));
		const closed = once(socket, "close");
		const get = "GET / HTTP/1.1\r\nHost: test\r\n\r\n";
		socket.write(get + get);
		await requests(2);
		drain.begin();
		socket.write(get);
		await requests(3);
		for (const [index, response] of waiting.entries()) response.end(String(index + 1));
		await closed;

		const responses = received.split("HTTP/1.1 ").slice(1);
		assert.deepEqual(
			responses.map((response) => [response.slice(0, 3), /connection: (\S+)/i.exec(response)?.[1], response.at(-1)]),
			[
				["200", "keep-alive", "1"],
				["200", "keep-alive", "2"],
				["200", "close", "3"],
			],
		);
	} finally {
		socket.destroy();
		server.close();
	}
});
