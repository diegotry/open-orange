// cloudflare:node routes fetch requests to node:http servers by port.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/cloudflare/node.ts#L1-L113

import * as net from "node:net";

import { portMapper, type PortHandler } from "../node-http/port-mapper.js";

interface ServerDescriptor {
	port?: number | null | undefined;
}

interface NodeStyleServer {
	listen(...args: unknown[]): unknown;
	address(): { port?: number | null | undefined } | string | null;
}

function validatePort(port: unknown): number {
	if (
		typeof port !== "number" ||
		!Number.isFinite(port) ||
		port < 0 ||
		port > 65535
	) {
		throw new Error("Failed to determine port for server");
	}
	return port;
}

function isNodeStyleServer(value: object): value is NodeStyleServer {
	return (
		"listen" in value &&
		typeof value.listen === "function" &&
		"address" in value &&
		typeof value.address === "function"
	);
}

function serverPort(server: NodeStyleServer): number | undefined {
	const address = server.address();
	return typeof address === "object" && address !== null && typeof address.port === "number"
		? address.port
		: undefined;
}

export async function handleAsNodeRequest(
	desc: number | ServerDescriptor,
	request: Request,
	env?: unknown,
	ctx?: unknown,
): Promise<Response> {
	const descriptor = typeof desc === "number" ? { port: desc } : desc;
	const port = validatePort(descriptor?.port);
	const instance = portMapper.get(port);
	if (instance === undefined) {
		throw Object.assign(
			new Error(
				`Http server with port ${port} not found. This is likely a bug with your code. ` +
					`You should check if server.listen() was called with the same port (${port})`,
			),
			{ code: "ERR_INVALID_ARG_VALUE" },
		);
	}
	return await instance.fetch(request, env, ctx);
}

// The platform socket a Worker's connect() handler receives.
interface InboundSocket {
	opened: Promise<{ localAddress?: string | null }>;
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
}

// The port of an inbound socket is the port of the address it was opened to.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/cloudflare/node.ts#L77-L88
function portFromAuthority(authority: string | null | undefined): number {
	const match = typeof authority === "string" ? /:(\d+)$/.exec(authority) : null;
	if (match === null) {
		throw new Error(
			`Failed to determine port for inbound socket from local address ${String(authority)}`,
		);
	}
	return validatePort(Number(match[1]));
}

function noServerError(port: number): Error {
	return Object.assign(
		new Error(
			`No net.Server is listening on port ${port}. Call server.listen(${port}) to accept ` +
				"connections arriving on that port.",
		),
		{ code: "ERR_INVALID_ARG_VALUE" },
	);
}

function asError(value: unknown): Error {
	return value instanceof Error ? value : new Error(String(value));
}

// A Worker's node:net servers listen on real ports of its host, so an inbound
// socket reaches the server on its port over loopback.
function openLoopback(port: number): Promise<net.Socket> {
	return new Promise((resolve, reject) => {
		const upstream = net.connect({ autoSelectFamily: true, host: "localhost", port });
		const onError = (error: Error & { code?: string }): void => {
			reject(error.code === "ECONNREFUSED" ? noServerError(port) : error);
		};
		upstream.once("error", onError);
		upstream.once("connect", () => {
			upstream.off("error", onError);
			resolve(upstream);
		});
	});
}

// Copies bytes both ways, half-closing each direction when its source ends.
// Settles once the loopback connection is closed.
function bridge(socket: InboundSocket, upstream: net.Socket): Promise<void> {
	const reader = socket.readable.getReader();
	const writer = socket.writable.getWriter();
	const closed = new Promise<void>((resolve, reject) => {
		let failure: Error | undefined;
		upstream.on("error", (error) => {
			failure = error;
		});
		upstream.once("close", () => {
			reader.cancel(failure).catch(() => undefined);
			if (failure === undefined) resolve();
			else reject(failure);
		});
	});
	const inbound = async (): Promise<void> => {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!upstream.write(value)) {
				await new Promise((drained) => upstream.once("drain", drained));
			}
		}
		upstream.end();
	};
	inbound().catch((error: unknown) => upstream.destroy(asError(error)));
	upstream.on("data", (chunk: Buffer) => {
		upstream.pause();
		writer.write(new Uint8Array(chunk)).then(
			() => upstream.resume(),
			(error: unknown) => upstream.destroy(asError(error)),
		);
	});
	let ended = false;
	upstream.once("end", () => {
		ended = true;
		writer.close().catch(() => undefined);
	});
	// A connection reset ends the inbound socket with an error instead of a FIN.
	upstream.once("close", () => {
		if (!ended) writer.abort().catch(() => undefined);
	});
	return closed;
}

// Routes an inbound platform socket to the net.Server listening on the port the
// socket arrived on. Resolves when the connection is finished.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/cloudflare/node.ts#L113-L141
export async function handleAsNodeConnection(
	socket: InboundSocket,
	_env?: unknown,
	_ctx?: unknown,
): Promise<void> {
	const port = portFromAuthority((await socket.opened).localAddress);
	await bridge(socket, await openLoopback(port));
}

export function connectHandler(): {
	connect(socket: InboundSocket, env?: unknown, ctx?: unknown): Promise<void>;
} {
	return {
		async connect(socket: InboundSocket, env?: unknown, ctx?: unknown): Promise<void> {
			await handleAsNodeConnection(socket, env, ctx);
		},
	};
}

export function httpServerHandler(
	desc: number | ServerDescriptor | NodeStyleServer,
): PortHandler {
	const descriptor = typeof desc === "number" ? { port: desc } : desc;
	if (descriptor == null) {
		throw new Error("Server descriptor cannot be null or undefined");
	}
	const isObject = typeof descriptor === "object";
	let port: unknown =
		isObject && "port" in descriptor ? descriptor.port : undefined;
	if (port == null && isObject && isNodeStyleServer(descriptor)) {
		port = serverPort(descriptor);
		if (port === undefined) {
			// listen() assigns the virtual port synchronously.
			descriptor.listen();
			port = serverPort(descriptor);
		}
	}
	const validated = validatePort(port);
	return {
		async fetch(request: Request, env?: unknown, ctx?: unknown): Promise<Response> {
			return await handleAsNodeRequest({ port: validated }, request, env, ctx);
		},
	};
}

export default { connectHandler, handleAsNodeConnection, handleAsNodeRequest, httpServerHandler };
