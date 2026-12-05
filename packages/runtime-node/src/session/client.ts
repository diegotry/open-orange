import { Buffer } from "node:buffer";
import { request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import type { Duplex } from "node:stream";

import { fetch as undiciFetch } from "undici";

import { runOutsideExecutionContext } from "../context.js";
import {
	durableObjectRequestHead,
	durableObjectTransportRequestHeaders,
	readDurableObjectResponseHead,
} from "../bindings/durable-objects/transport-head.js";
import { openCapnWebWebSocketClientSession } from "../bindings/durable-objects/rpc/capnweb.js";
import { encodeRpcValue } from "../bindings/durable-objects/rpc/codec.js";
import { isRecord } from "../bindings/unknown-values.js";
import type { ServiceQueueResult, ServiceScheduledResult, ServiceStubBackend } from "../bindings/service.js";
import { createStub, type CallOutcome, type Capability } from "../rpc/loopback.js";
import { callRemote } from "../rpc/remote.js";
import { Headers, Request, requestBodyLength, Response } from "../globals/http.js";
import { connectNetworkWebSocket } from "../internal/network-websockets.js";
import { waitForOutputGate } from "../internal/output-gate.js";
import { connectInProcess, type Socket, type SocketAddress, type SocketOptions } from "../modules/cloudflare-sockets/socket.js";
import {
	connectTunnelProtocol,
	encodeServiceTarget,
	pipeSocketToTunnel,
	serviceTargetHeader,
	sessionRoutes,
	sessionTokenHeader,
} from "./wire.js";
import { workerNotFoundMessage, type ReachableSessionWorker, type SessionWorkers } from "./workers.js";

export interface RemoteServiceOptions {
	entrypoint: string;
	// What a call to a Worker that is not running gets. A service binding
	// follows Wrangler's dev registry. A dispatch namespace follows Cloudflare.
	missing: "dispatch-namespace" | "service";
	service: string;
	workers: SessionWorkers;
}

function missingError(options: RemoteServiceOptions): Error {
	// https://github.com/cloudflare/cloudflare-docs/blob/371d22407a908dd996b81e83bce20d7493e2de70/src/content/docs/cloudflare-for-platforms/workers-for-platforms/configuration/dynamic-dispatch.mdx#L300-L309
	return new Error(
		options.missing === "dispatch-namespace"
			? `Worker not found. Worker "${options.service}" is not running in this orange dev session.`
			: workerNotFoundMessage(options.service),
	);
}

function origin(worker: ReachableSessionWorker): string {
	const { host, port } = worker.internalAddress;
	return `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
}

function callHeaders(
	options: RemoteServiceOptions,
	props: unknown,
): Record<string, string> {
	return {
		[serviceTargetHeader]: encodeServiceTarget({
			entrypoint: options.entrypoint,
			...(props === undefined ? {} : { props }),
		}),
		[sessionTokenHeader]: options.workers.token,
	};
}

async function remoteFetch(
	options: RemoteServiceOptions,
	request: Request,
	props: unknown,
): Promise<Response> {
	const worker = options.workers.reachable(options.service);
	if (worker === undefined) {
		if (options.missing === "dispatch-namespace") throw missingError(options);
		return new Response(workerNotFoundMessage(options.service), { status: 503 });
	}
	if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
		throw new Error(
			`OpenOrange does not yet forward WebSocket upgrades through a service binding to Worker "${options.service}". Connect to that Worker's own URL instead.`,
		);
	}
	const url = new URL(sessionRoutes.fetch, origin(worker));
	url.searchParams.set("url", request.url);
	const head = durableObjectRequestHead(request);
	// Workerd sends a stream's declared expectedLength as Content-Length.
	const bodyLength = requestBodyLength(request);
	if (bodyLength !== undefined && !request.headers.has("content-length")) {
		head.headers.push(["content-length", String(bodyLength)]);
	}
	const headers: Record<string, string> = { ...callHeaders(options, props) };
	for (const [name, value] of durableObjectTransportRequestHeaders(head)) headers[name] = value;
	const response = await undiciFetch(url, {
		body: request.body,
		headers,
		method: request.body === null ? "GET" : "POST",
		redirect: "manual",
		signal: request.signal,
		...(request.body === null ? {} : { duplex: "half" }),
	});
	const responseHead = readDurableObjectResponseHead(response);
	if (responseHead === undefined) {
		throw new Error(await response.text());
	}
	return new Response(response.body, {
		headers: new Headers(responseHead.headers),
		status: response.status,
		statusText: responseHead.statusText,
	});
}

// One Cap'n Web session per peer runtime carries every RPC call to it, and the
// stubs those calls return, for as long as the peer runs.
const capabilitySessions = new Map<string, Promise<object>>();

function capabilitySession(options: RemoteServiceOptions): Promise<object> {
	const worker = options.workers.reachable(options.service);
	if (worker === undefined) return Promise.reject(missingError(options));
	const base = origin(worker);
	const existing = capabilitySessions.get(base);
	if (existing !== undefined) return existing;
	// The session outlives the request that opens it, so its messages must not run in that request.
	const opening = runOutsideExecutionContext(async (): Promise<object> => {
		const url = new URL(sessionRoutes.capabilities, base.replace(/^http/, "ws"));
		const connection = await connectNetworkWebSocket(url.href, {
			headers: { [sessionTokenHeader]: options.workers.token },
			protocols: [],
		});
		if (connection.kind === "rejected") {
			connection.response.resume();
			throw new Error(
				`Service RPC session to Worker "${options.service}" failed with status ${connection.response.statusCode}`,
			);
		}
		const webSocket = connection.webSocket;
		webSocket.binaryType = "arraybuffer";
		const forget = (): void => {
			if (capabilitySessions.get(base) === opening) capabilitySessions.delete(base);
		};
		webSocket.addEventListener("close", forget);
		webSocket.addEventListener("error", forget);
		return openCapnWebWebSocketClientSession(webSocket);
	});
	capabilitySessions.set(base, opening);
	opening.catch(() => {
		if (capabilitySessions.get(base) === opening) capabilitySessions.delete(base);
	});
	return opening;
}

// Each call is a new event of the callee's entrypoint, like a call through a
// local service binding. Unlike a Durable Object stub, a failed call does not
// break the service stub.
class RemoteEntrypointCapability implements Capability {
	constructor(
		readonly options: RemoteServiceOptions,
		readonly props: unknown,
	) {}

	call(path: readonly string[], args: readonly unknown[] | undefined): CallOutcome {
		return callRemote(args, async (envelope) => {
			const session = await capabilitySession(this.options);
			const callEntrypoint: unknown = Reflect.get(session, "callEntrypoint");
			if (typeof callEntrypoint !== "function") throw new TypeError("Service RPC session is invalid");
			return await Reflect.apply(callEntrypoint, session, [
				this.options.entrypoint,
				encodeRpcValue(this.props),
				[...path],
				envelope,
			]);
		});
	}

	dup(): Capability {
		return this;
	}

	dispose(): void {}
}

function remoteRoot(options: RemoteServiceOptions, props: unknown): object {
	return createStub(new RemoteEntrypointCapability(options, props));
}

// A raw tunnel to the callee's handler, so TCP half-close and backpressure carry over unframed.
function openConnectTunnel(worker: ReachableSessionWorker, headers: Record<string, string>): Promise<Duplex> {
	const { host, port } = worker.internalAddress;
	return new Promise((resolveTunnel, rejectTunnel) => {
		const request = httpRequest({
			// A caller may keep writing after the callee finishes, so this side doesn't end with it.
			createConnection: () => netConnect({ allowHalfOpen: true, host, port }),
			headers: { ...headers, connection: "upgrade", upgrade: connectTunnelProtocol },
			path: sessionRoutes.connect,
		});
		request.once("upgrade", (_response, socket, head) => {
			if (head.byteLength > 0) socket.unshift(head);
			resolveTunnel(socket);
		});
		request.once("response", (response) => {
			const chunks: Buffer[] = [];
			response.on("data", (chunk: Buffer) => chunks.push(chunk));
			response.once("end", () => rejectTunnel(new Error(Buffer.concat(chunks).toString("utf8"))));
		});
		request.once("error", rejectTunnel);
		request.end();
	});
}

function connectRemote(
	options: RemoteServiceOptions,
	address: string | SocketAddress,
	socketOptions: SocketOptions | undefined,
	props: unknown,
): Socket {
	const outputLock = waitForOutputGate();
	return connectInProcess(address, socketOptions, async (accept) => {
		await outputLock;
		const worker = options.workers.reachable(options.service);
		if (worker === undefined) throw missingError(options);
		const tunnel = await openConnectTunnel(worker, {
			[serviceTargetHeader]: encodeServiceTarget({
				address,
				entrypoint: options.entrypoint,
				...(props === undefined ? {} : { props }),
				...(socketOptions === undefined ? {} : { socketOptions }),
			}),
			[sessionTokenHeader]: options.workers.token,
		});
		await pipeSocketToTunnel(accept(), tunnel, socketOptions?.allowHalfOpen !== true);
	});
}

function invalidResult(): TypeError {
	return new TypeError("Service RPC session returned an invalid result");
}

function outcomeOf(value: unknown): "exception" | "ok" {
	if (value !== "exception" && value !== "ok") throw invalidResult();
	return value;
}

function retryOf(value: unknown): { delaySeconds?: number } {
	const delaySeconds: unknown = isRecord(value) ? value.delaySeconds : undefined;
	if (delaySeconds !== undefined && typeof delaySeconds !== "number") throw invalidResult();
	return delaySeconds === undefined ? {} : { delaySeconds };
}

function queueResult(value: unknown): ServiceQueueResult {
	if (!isRecord(value) || !isRecord(value.retryBatch)) throw invalidResult();
	const { ackAll, explicitAcks, retryMessages } = value;
	if (typeof ackAll !== "boolean" || typeof value.retryBatch.retry !== "boolean") throw invalidResult();
	if (!Array.isArray(explicitAcks) || !Array.isArray(retryMessages)) throw invalidResult();
	return {
		ackAll,
		explicitAcks: explicitAcks.map((id: unknown) => {
			if (typeof id !== "string") throw invalidResult();
			return id;
		}),
		outcome: outcomeOf(value.outcome),
		retryBatch: { ...retryOf(value.retryBatch), retry: value.retryBatch.retry },
		retryMessages: retryMessages.map((message: unknown) => {
			const msgId: unknown = isRecord(message) ? message.msgId : undefined;
			if (typeof msgId !== "string") throw invalidResult();
			return { ...retryOf(message), msgId };
		}),
	};
}

function scheduledResult(value: unknown): ServiceScheduledResult {
	if (!isRecord(value) || typeof value.noRetry !== "boolean") throw invalidResult();
	return { noRetry: value.noRetry, outcome: outcomeOf(value.outcome) };
}

async function callSession(options: RemoteServiceOptions, method: string, args: readonly unknown[]): Promise<unknown> {
	const session = await capabilitySession(options);
	const call: unknown = Reflect.get(session, method);
	if (typeof call !== "function") throw new TypeError("Service RPC session is invalid");
	return await Reflect.apply(call, session, args);
}

export function remoteServiceBackend(options: RemoteServiceOptions): ServiceStubBackend {
	return {
		connect: (address, socketOptions, props) => connectRemote(options, address, socketOptions, props),
		fetch: (request, props) => remoteFetch(options, request, props),
		// The peer validates the messages, so a bad message rejects as it does for a local Worker.
		async queue(queueName, messages, metadata): Promise<ServiceQueueResult> {
			await waitForOutputGate();
			return queueResult(
				await callSession(options, "queue", [options.entrypoint, queueName, encodeRpcValue([messages, metadata])]),
			);
		},
		root: (props) => remoteRoot(options, props),
		async scheduled(scheduledOptions, props): Promise<ServiceScheduledResult> {
			await waitForOutputGate();
			return scheduledResult(
				await callSession(options, "scheduled", [
					options.entrypoint,
					encodeRpcValue(props),
					encodeRpcValue(scheduledOptions),
				]),
			);
		},
	};
}
