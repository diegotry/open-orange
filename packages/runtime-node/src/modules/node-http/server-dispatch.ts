// Hands a fetch Request to a node:http server and builds the fetch Response from what the server
// writes, without an HTTP parser in between, as workerd's server does: the request body feeds the
// IncomingMessage directly and the ServerResponse feeds the Response body. The messages stay
// Node.js' own classes, or the ones the server's options name.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/node/internal/internal_http_server.ts#L253-L325

import * as http from "node:http";
import { isIPv4, Socket } from "node:net";
import { getDefaultHighWaterMark } from "node:stream";

import { ERR_STREAM_PREMATURE_CLOSE } from "../node-internal/errors.js";
import { nodeRequestHeaders } from "./fetch-conversion.js";

type IncomingMessageClass = typeof http.IncomingMessage;
type ServerResponseClass = typeof http.ServerResponse;

export interface MessageClasses {
	IncomingMessage: IncomingMessageClass;
	ServerResponse: ServerResponseClass;
}

type WriteCallback = (error?: Error | null) => void;

// A descriptor without a prototype, so a field that Worker code adds to Object.prototype does not
// change it.
function descriptor(fields: PropertyDescriptor): PropertyDescriptor {
	return Object.assign(Object.create(null), fields);
}

function noop(): void {}

function asError(value: unknown): Error {
	return value instanceof Error ? value : new Error(String(value));
}

// A socket delivers at most this much per read, so a large body reaches 'data' in several chunks
// however the runtime handed it over.
const MAX_CHUNK = 64 * 1024;

// The request body. `reader` is acquired on the first read and held for the message's lifetime.
interface RequestBody {
	stream: ReadableStream<Uint8Array>;
	reader?: ReadableStreamDefaultReader<Uint8Array>;
	reading: boolean;
}

// Null for a request without a body.
const requestBodies = new WeakMap<http.IncomingMessage, RequestBody | null>();

// Pumps the body into the message until push() reports backpressure or the body ends. A read
// that is pending when the message is destroyed is dropped. A chunk the message cannot take,
// such as a view over a detached ArrayBuffer, aborts it like a failing body.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/node/internal/internal_http_incoming.ts#L237-L268
async function pumpRequestBody(message: http.IncomingMessage, body: RequestBody): Promise<void> {
	if (body.reading) return;
	body.reading = true;
	try {
		body.reader ??= body.stream.getReader();
		while (!message.destroyed) {
			const result = await body.reader.read();
			if (message.destroyed) break;
			if (result.done) {
				message.complete = true;
				message.push(null);
				break;
			}
			const view = result.value;
			const chunk = Buffer.from(view.buffer, view.byteOffset, view.byteLength);
			let more = true;
			for (let offset = 0; offset < chunk.length; offset += MAX_CHUNK) {
				more = message.push(chunk.subarray(offset, offset + MAX_CHUNK));
			}
			if (!more) break;
		}
	} catch (error) {
		message.destroy(asError(error));
	} finally {
		body.reading = false;
	}
}

const bridgedIncomingMessages = new WeakMap<IncomingMessageClass, IncomingMessageClass>();

function bridgedIncomingMessage(Base: IncomingMessageClass): IncomingMessageClass {
	const cached = bridgedIncomingMessages.get(Base);
	if (cached !== undefined) return cached;
	class BridgedIncomingMessage extends Base {
		constructor(socket: ConstructorParameters<IncomingMessageClass>[0]) {
			super(socket);
			// workerd keeps this field of older Node.js versions.
			// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/node/internal/internal_http_incoming.ts#L88
			Reflect.set(this, "_paused", false);
		}

		// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/node/internal/internal_http_incoming.ts#L273-L292
		override _read(size: number): void {
			const body = requestBodies.get(this);
			if (body === undefined) {
				super._read(size);
				return;
			}
			if (Reflect.get(this, "_consuming") !== true) {
				const state: unknown = Reflect.get(this, "_readableState");
				if (typeof state === "object" && state !== null) Reflect.set(state, "readingMore", false);
				Reflect.set(this, "_consuming", true);
			}
			// A request without a body ended when it was dispatched.
			if (body === null) return;
			void pumpRequestBody(this, body);
		}

		// Destroying the message cancels its body, and leaves the response writable. An error
		// is emitted only to an 'error' listener, as in Node.js.
		// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/node/internal/internal_http_incoming.ts#L304-L328
		override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
			const body = requestBodies.get(this);
			if (body === undefined) {
				super._destroy(error, callback);
				return;
			}
			if (!this.readableEnded || !this.complete) {
				Reflect.set(this, "aborted", true);
				this.emit("aborted");
			}
			if (!this.complete && body !== null) {
				const reason = error ?? undefined;
				const cancelled =
					body.reader === undefined ? body.stream.cancel(reason) : body.reader.cancel(reason);
				cancelled.catch(() => undefined);
			}
			queueMicrotask(() => callback(this.listenerCount("error") === 0 ? undefined : error));
		}
	}
	bridgedIncomingMessages.set(Base, BridgedIncomingMessage);
	return BridgedIncomingMessage;
}

// The response of one dispatch.
interface ResponseBridge {
	/** Characters of the header string that the socket has yet to receive and drop. */
	headerChars: number;
	controller: ReadableByteStreamController | null;
	/** Set once the body stream is closed or errored. */
	settled: boolean;
	contentLength: number | null;
	bytesWritten: number;
	/** Body bytes the stream holds for its reader before write() reports backpressure. */
	queueLimit: number;
	/** Set when write() reported backpressure, until the reader takes bytes. */
	needDrain: boolean;
	/** Emits the response's 'drain'. */
	drain(): void;
	resolve(response: Response): void;
	reject(error: unknown): void;
}

const responseBridges = new WeakMap<http.ServerResponse, ResponseBridge>();

// workerd's ServerResponse resolves the fetch Response when the headers go out, feeds the body
// stream with every later write, and closes it at 'finish'.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/node/internal/internal_http_server.ts#L410-L560
function sendHeaders(response: http.ServerResponse, bridge: ResponseBridge, header: string): void {
	const [statusLine = "", ...lines] = header.split("\r\n");
	const match = /^HTTP\/\d+\.\d+ (\d+) (.*)$/.exec(statusLine);
	const headers = new Headers();
	for (const line of lines) {
		if (line === "") continue;
		const separator = line.indexOf(": ");
		const name = line.slice(0, separator);
		const value = line.slice(separator + 2);
		headers.append(name, value);
		if (name.toLowerCase() === "content-length") bridge.contentLength = Number.parseInt(value, 10);
	}
	if (bridge.contentLength !== null && Number.isNaN(bridge.contentLength)) bridge.contentLength = null;
	const status = match === null ? response.statusCode : Number(match[1]);
	// A fetch Response with one of these statuses cannot have a body.
	const hasBody = Reflect.get(response, "_hasBody") !== false && ![101, 204, 205, 304].includes(status);
	const body = hasBody
		? new ReadableStream(
				{
					type: "bytes",
					start(controller: ReadableByteStreamController): void {
						bridge.controller = controller;
					},
					// The reader took bytes, so a handler that write() held back may continue. enqueue()
					// calls pull() at once, and a write from a 'drain' listener inside the socket's
					// own write would be lost, so 'drain' follows on the next tick, as a socket's does.
					pull(): void {
						if (!bridge.needDrain) return;
						bridge.needDrain = false;
						process.nextTick(bridge.drain);
					},
					cancel(reason: unknown): void {
						response.destroy(reason instanceof Error ? reason : undefined);
						if (!(reason instanceof Error) && reason !== undefined) {
							Object.defineProperty(response, "errored", descriptor({ configurable: true, value: reason }));
						}
					},
				},
				{ highWaterMark: bridge.queueLimit },
			)
		: null;
	if (body === null) bridge.settled = true;
	bridge.resolve(
		new Response(body, {
			headers,
			status,
			statusText: match?.[2] ?? response.statusMessage,
		}),
	);
}

// Writes reach the body stream as copies: the byte stream's enqueue would detach the caller's
// buffer, and a view over a SharedArrayBuffer cannot be transferred at all. A declared
// Content-Length caps the body at parseInt's reading of it.
function deliverBody(bridge: ResponseBridge, chunk: unknown, encoding: BufferEncoding | "buffer"): void {
	let data = chunk;
	if (bridge.headerChars > 0 && typeof data === "string") {
		const skip = Math.min(bridge.headerChars, data.length);
		data = data.slice(skip);
		bridge.headerChars -= skip;
	}
	if (bridge.settled) return;
	let bytes: Uint8Array;
	if (typeof data === "string") {
		bytes = Buffer.from(data, encoding === "buffer" ? "utf8" : encoding);
	} else if (data instanceof Uint8Array) {
		bytes = data;
	} else {
		return;
	}
	if (bridge.contentLength !== null) {
		const remaining = Math.max(bridge.contentLength - bridge.bytesWritten, 0);
		if (bytes.length > remaining) bytes = bytes.subarray(0, remaining);
	}
	bridge.bytesWritten += bytes.length;
	if (bytes.length === 0) return;
	bridge.controller?.enqueue(new Uint8Array(bytes));
}

function settleBody(bridge: ResponseBridge, error: unknown): void {
	bridge.reject(error);
	if (bridge.settled) return;
	bridge.settled = true;
	if (error === undefined) bridge.controller?.close();
	else bridge.controller?.error(error);
}

const bridgedServerResponses = new WeakMap<ServerResponseClass, Function>();

// Returns a constructor of (request, options), which Node.js' ServerResponse takes.
function bridgedServerResponse(Base: ServerResponseClass): Function {
	const cached = bridgedServerResponses.get(Base);
	if (cached !== undefined) return cached;
	const baseStoreHeader: unknown = Reflect.get(Base.prototype, "_storeHeader");
	const baseSend: unknown = Reflect.get(Base.prototype, "_send");
	class BridgedServerResponse extends Base {
		// The body goes into the fetch Response unframed, so no chunked encoding is applied.
		_storeHeader(...args: unknown[]): void {
			if (typeof baseStoreHeader === "function") Reflect.apply(baseStoreHeader, this, args);
			Reflect.set(this, "chunkedEncoding", false);
		}

		_send(data: unknown, ...rest: unknown[]): unknown {
			const bridge = responseBridges.get(this);
			const header: unknown = Reflect.get(this, "_header");
			if (bridge !== undefined && Reflect.get(this, "_headerSent") !== true && typeof header === "string") {
				bridge.headerChars = header.length;
				sendHeaders(this, bridge, header);
			}
			// Empty views, detached ones included, contribute nothing.
			const sent = ArrayBuffer.isView(data) && data.byteLength === 0 ? "" : data;
			return typeof baseSend === "function" ? Reflect.apply(baseSend, this, [sent, ...rest]) : false;
		}

		// Once end() has handed the body off, destroy() aborts nothing: it marks the response
		// destroyed and errored, and the whole body still reaches the client. Before that,
		// destroy(error) emits 'error' and then 'close'.
		// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/node/internal/internal_http_server.ts#L573-L596
		override destroy(error?: Error): this {
			if (this.destroyed) return this;
			if (this.writableEnded) {
				this.destroyed = true;
				Object.defineProperty(this, "errored", descriptor({ configurable: true, value: error }));
				return this;
			}
			// Queued before the socket's teardown, so 'error' precedes 'close'.
			if (error !== undefined && error !== null) {
				process.nextTick(() => this.emit("error", error));
			}
			super.destroy(error);
			return this;
		}
	}
	bridgedServerResponses.set(Base, BridgedServerResponse);
	return BridgedServerResponse;
}

// Stands in for the connection: the response writes into it, and it hands the bytes to the
// Response body. It is never connected, so only these writes reach it. A write reports
// backpressure by what the body stream holds for its reader, since every write reaches the
// stream at once.
class BridgeSocket extends Socket {
	#deliver: (chunk: unknown, encoding: BufferEncoding | "buffer") => void;
	#accepting: (pending: number) => boolean;

	constructor(
		highWaterMark: number,
		deliver: (chunk: unknown, encoding: BufferEncoding | "buffer") => void,
		accepting: (pending: number) => boolean,
	) {
		const options = { allowHalfOpen: true, writableHighWaterMark: highWaterMark };
		super(options);
		this.#deliver = deliver;
		this.#accepting = accepting;
		// destroy(error) on the response destroys its socket with that error.
		this.on("error", () => undefined);
	}

	override _read(): void {}

	override _write(chunk: unknown, encoding: BufferEncoding, callback: WriteCallback): void {
		this.#deliver(chunk, encoding);
		callback();
	}

	override _writev(chunks: Array<{ chunk: unknown; encoding: BufferEncoding }>, callback: WriteCallback): void {
		for (const { chunk, encoding } of chunks) this.#deliver(chunk, encoding);
		callback();
	}

	override write(...args: unknown[]): boolean {
		Reflect.apply(Socket.prototype.write, this, args);
		// Node.js corks the socket for the rest of the tick on every write, so bytes it still
		// holds count against the limit too.
		return this.#accepting(this.writableLength);
	}
}

// The socket reports the addresses that workerd gives a request's socket, which libraries such as
// Express read for `req.ip` and `req.secure`.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/node/internal/internal_http_incoming.ts#L88-L165
// A getter of value that reads undefined once the socket is destroyed, as a closed socket's
// addresses do.
function whileConnected<Value>(socket: Socket, value: Value): () => Value | undefined {
	return function () {
		return socket.destroyed ? undefined : value;
	};
}

function defineSocketAddress(socket: Socket, headers: Headers, localPort: number | undefined): void {
	const connectingIp = headers.get("cf-connecting-ip");
	const remotePort = (Math.random() * 0x8000) | 0x8000;
	Object.defineProperties(socket, {
		encrypted: descriptor({ configurable: true, value: headers.get("x-forwarded-proto") === "https" }),
		localAddress: descriptor({ configurable: true, value: headers.get("host") ?? "127.0.0.1" }),
		localPort: descriptor({ configurable: true, value: localPort }),
		remoteAddress: descriptor({ configurable: true, get: whileConnected(socket, connectingIp ?? "127.0.0.1") }),
		remoteFamily: descriptor({
			configurable: true,
			get: whileConnected(socket, connectingIp === null || isIPv4(connectingIp) ? "IPv4" : "IPv6"),
		}),
		remotePort: descriptor({ configurable: true, get: whileConnected(socket, remotePort) }),
	});
}

// Per-request code creates no named function, and the default classes exist before any request:
// a development build names functions at creation with a descriptor literal, which a field that
// Worker code adds to Object.prototype would break.
bridgedIncomingMessage(http.IncomingMessage);
bridgedServerResponse(http.ServerResponse);

export function dispatchToServer(
	server: http.Server,
	classes: MessageClasses,
	request: Request,
	env: unknown,
	ctx: unknown,
): Promise<Response> {
	const { promise, resolve, reject } = Promise.withResolvers<Response>();
	// The promise settles once; a rejection after the Response resolved is a no-op.
	promise.catch(() => undefined);
	const highWaterMark: unknown = Reflect.get(server, "highWaterMark");
	const responseHighWaterMark = typeof highWaterMark === "number" ? highWaterMark : getDefaultHighWaterMark(false);
	const bridge: ResponseBridge = {
		bytesWritten: 0,
		contentLength: null,
		controller: null,
		drain: noop,
		headerChars: 0,
		needDrain: false,
		// OpenOrange: workerd queues every write after the headers in the body stream, unbounded.
		// Orange bounds it so a large response streamed to a slow client does not grow memory
		// without limit. The floor keeps small writes accepted, as workerd's
		// writesAlwaysAcceptedAfterHeaders test expects of a response with a tiny highWaterMark.
		// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/node/internal/internal_http_outgoing.ts#L930-L944
		queueLimit: Math.max(responseHighWaterMark, getDefaultHighWaterMark(false)),
		reject,
		resolve,
		settled: false,
	};
	const socket = new BridgeSocket(
		responseHighWaterMark,
		(chunk, encoding) => deliverBody(bridge, chunk, encoding),
		(pending) => {
			const desiredSize = bridge.controller?.desiredSize ?? Number.POSITIVE_INFINITY;
			if (bridge.settled || desiredSize === null || desiredSize - pending > 0) return true;
			bridge.needDrain = true;
			return false;
		},
	);
	const address = server.address();
	defineSocketAddress(socket, request.headers, typeof address === "string" ? undefined : address?.port);

	const Incoming = bridgedIncomingMessage(classes.IncomingMessage);
	const incoming = new Incoming(socket);
	incoming.httpVersionMajor = 1;
	incoming.httpVersionMinor = 1;
	incoming.httpVersion = "1.1";
	incoming.method = request.method;
	const url = new URL(request.url);
	incoming.url = url.pathname + url.search;
	const rawHeaders = nodeRequestHeaders(request);
	Reflect.apply(Reflect.get(incoming, "_addHeaderLines"), incoming, [rawHeaders, rawHeaders.length]);
	requestBodies.set(incoming, request.body === null ? null : { reading: false, stream: request.body });
	// A request without a body ends at once.
	if (request.body === null) {
		incoming.complete = true;
		incoming.push(null);
	}
	// workerd exposes the Worker env, ctx, and cf on the request.
	const cloudflare: Record<string, unknown> = { ctx, env };
	if ("cf" in request) cloudflare.cf = request.cf;
	Reflect.set(incoming, "cloudflare", cloudflare);

	// Node.js' ServerResponse takes these options, which its type declarations omit.
	const response: unknown = Reflect.construct(bridgedServerResponse(classes.ServerResponse), [
		incoming,
		{
			highWaterMark: typeof highWaterMark === "number" ? highWaterMark : undefined,
			rejectNonStandardBodyWrites: Reflect.get(server, "rejectNonStandardBodyWrites") === true,
		},
	]);
	if (!(response instanceof http.ServerResponse)) throw new TypeError("ServerResponse construction failed");
	// workerd's responses carry no Date header.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/node/internal/internal_http_outgoing.ts#L223
	response.sendDate = false;
	responseBridges.set(response, bridge);
	// As Node.js' server does when its socket drains: the response forgets its backpressure and
	// emits 'drain'.
	const kNeedDrain = Object.getOwnPropertySymbols(response).find((symbol) => symbol.description === "kNeedDrain");
	bridge.drain = () => {
		if (response.writableEnded || response.destroyed) return;
		if (kNeedDrain !== undefined) Reflect.set(response, kNeedDrain, false);
		response.emit("drain");
	};
	// The reply to a HEAD carries no body, whatever the handler writes.
	if (request.method === "HEAD") Reflect.set(response, "_hasBody", false);
	response.assignSocket(socket);

	let finished = false;
	response.once("finish", () => {
		finished = true;
		// A bodiless response may finish without writing, so its headers go out here.
		const header: unknown = Reflect.get(response, "_header");
		if (Reflect.get(response, "_headerSent") !== true && typeof header === "string") {
			Reflect.set(response, "_headerSent", true);
			sendHeaders(response, bridge, header);
		}
		settleBody(bridge, undefined);
		// As in Node.js, the request's unread body is dropped and 'close' follows 'finish'.
		if (Reflect.get(incoming, "_consuming") !== true && !incoming.readableFlowing) {
			Reflect.apply(Reflect.get(incoming, "_dump"), incoming, []);
		}
		if (response.socket !== null) response.detachSocket(socket);
		queueMicrotask(() => {
			if (Reflect.get(response, "_closed") === true) return;
			response.destroyed = true;
			Reflect.set(response, "_closed", true);
			response.emit("close");
		});
	});
	response.on("error", (error: unknown) => settleBody(bridge, error));
	// Destroyed before finishing: the fetch fails, or the body ends prematurely. As when Node.js'
	// connection closes, the request is aborted too, so its 'close' tells the handler.
	response.once("close", () => {
		const errored: unknown = response.errored;
		settleBody(bridge, errored ?? new ERR_STREAM_PREMATURE_CLOSE());
		if (!finished && !incoming.destroyed) incoming.destroy();
	});

	try {
		server.emit("request", incoming, response);
	} catch (error) {
		response.destroy(asError(error));
		return Promise.reject(error);
	}
	return promise;
}
