// node:http for Workers. Servers never bind a host port: like workerd,
// listen() registers the server in a per-Worker port map and requests reach it
// through cloudflare:node.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/node/internal/internal_http_server.ts#L173-L370

import { EventEmitter } from "node:events";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import {
	ERR_INVALID_ARG_VALUE,
	ERR_SERVER_ALREADY_LISTEN,
} from "../node-internal/errors.js";
import { validatePort } from "../node-internal/validators.js";
import {
	findSuitablePort,
	normalizeListenArgs,
	portMapper,
} from "./port-mapper.js";
import { dispatchToServer, type MessageClasses } from "./server-dispatch.js";

export * from "node:http";

// workerd rejects request targets that would replace the configured authority
// when resolved against it: `//host`, any `/` and `\\` pair, or a scheme.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/node/internal/internal_http_client.ts#L50-L53
const AUTHORITY_OVERRIDE_REGEX = /^(?:[/\\]{2}|[^/\\]*:)/;

function requestPathError(path: unknown): Error | undefined {
	if (typeof path === "string" && AUTHORITY_OVERRIDE_REGEX.test(path)) {
		return new ERR_INVALID_ARG_VALUE(
			"options.path",
			path,
			"must be a path-only request target",
		);
	}
	return undefined;
}

function validateRequestPath(path: unknown): void {
	const error = requestPathError(path);
	if (error !== undefined) throw error;
}

function optionsPath(args: readonly unknown[]): unknown {
	for (const arg of args.slice(0, 2)) {
		if (typeof arg === "object" && arg !== null && !(arg instanceof URL)) {
			if ("path" in arg) return arg.path;
		}
	}
	return undefined;
}

type ClientRequestArgs = ConstructorParameters<typeof http.ClientRequest>;

// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/node/internal/internal_http_client.ts#L115-L139
export class ClientRequest extends http.ClientRequest {
	constructor(...args: ClientRequestArgs) {
		validateRequestPath(optionsPath(args));
		super(...args);
	}

	// `path` is a public field, so workerd checks it again before sending.
	// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/node/internal/internal_http_client.ts#L380-L392
	#rejectMutatedPath(): boolean {
		if (this.headersSent) return false;
		const error = requestPathError(this.path);
		if (error === undefined) return false;
		this.destroy(error);
		return true;
	}

	override write(...args: unknown[]): boolean {
		if (this.#rejectMutatedPath()) return false;
		return Boolean(Reflect.apply(super.write, this, args));
	}

	override end(...args: unknown[]): this {
		if (this.#rejectMutatedPath()) return this;
		// OutgoingMessage.end() always returns the message itself.
		Reflect.apply(super.end, this, args);
		return this;
	}

	override flushHeaders(): void {
		if (this.#rejectMutatedPath()) return;
		super.flushHeaders();
	}

	// workerd's destroy() without an error closes the request quietly. Node
	// emits "socket hang up" unless the request was aborted.
	override destroy(error?: Error): this {
		if (
			error === undefined &&
			!this.destroyed &&
			Reflect.get(this, "res") == null
		) {
			Reflect.set(this, "aborted", true);
		}
		return super.destroy(error);
	}
}

export function request(...args: unknown[]): ClientRequest {
	// SAFETY: Node's ClientRequest accepts the (url, options, callback) forms of http.request at runtime and validates them itself, but @types/node declares only its (urlOrOptions, callback) constructor.
	return new ClientRequest(...(args as ClientRequestArgs));
}

export function get(...args: unknown[]): ClientRequest {
	const outgoing = request(...args);
	outgoing.end();
	return outgoing;
}

type ServerArgs = [options?: http.ServerOptions | http.RequestListener, listener?: http.RequestListener];

export class Server extends http.Server {
	#port: number | null = null;
	#classes: MessageClasses;

	constructor(...args: ServerArgs) {
		// SAFETY: Node.js validates the (options, listener) and (listener) forms itself, and rejects options that are not an object with ERR_INVALID_ARG_TYPE.
		super(...(args as [http.ServerOptions, http.RequestListener?]));
		const [options] = args;
		const given = typeof options === "object" && options !== null ? options : {};
		this.#classes = {
			IncomingMessage: given.IncomingMessage ?? http.IncomingMessage,
			ServerResponse: given.ServerResponse ?? http.ServerResponse,
		};
		// The server captures its listeners' rejections: a Worker cannot die of an unhandled
		// rejection as Node's process would, and the client would wait for a response forever.
		// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/node/internal/internal_http_server.ts#L218-L251
		const kCapture = Object.getOwnPropertySymbols(this).find((symbol) => symbol.description === "kCapture");
		if (kCapture !== undefined) Reflect.set(this, kCapture, true);
	}

	// A request listener's rejection destroys its response. Another event's is emitted as
	// 'error', and an 'error' listener's own rejection is thrown uncaught.
	[EventEmitter.captureRejectionSymbol](error: unknown, event: string | symbol, ...args: unknown[]): void {
		if (event === "request") {
			const response = args[1];
			if (response instanceof http.ServerResponse) {
				response.destroy(error instanceof Error ? error : new Error(String(error)));
			}
			return;
		}
		if (event === "error" || this.listenerCount("error") === 0) {
			queueMicrotask(() => {
				throw error;
			});
			return;
		}
		this.emit("error", error);
	}

	override listen(...args: unknown[]): this {
		const normalized = normalizeListenArgs(args);
		let port = 0;
		if (
			typeof normalized.port === "number" ||
			typeof normalized.port === "string"
		) {
			port = validatePort(normalized.port, "options.port");
		}
		if (this.#port != null || portMapper.has(port)) {
			throw new ERR_SERVER_ALREADY_LISTEN();
		}
		if (normalized.callback !== undefined) {
			this.once("listening", normalized.callback);
		}
		this.#port = findSuitablePort(port);
		portMapper.set(this.#port, {
			fetch: (request: Request, env?: unknown, ctx?: unknown) =>
				dispatchToServer(this, this.#classes, request, env, ctx),
		});
		queueMicrotask(() => this.emit("listening"));
		return this;
	}

	override close(callback?: (error?: Error) => void): this {
		if (this.#port != null) {
			portMapper.delete(this.#port);
			this.#port = null;
		}
		if (typeof callback === "function") this.once("close", callback);
		queueMicrotask(() => this.emit("close"));
		return this;
	}

	override address(): AddressInfo | null {
		if (this.#port == null) return null;
		return { address: "127.0.0.1", family: "IPv4", port: this.#port };
	}

	override ref(): this {
		return this;
	}

	override unref(): this {
		return this;
	}

	override getConnections(
		callback?: (error: Error | null, count: number) => void,
	): this {
		if (callback !== undefined) queueMicrotask(() => callback(null, 0));
		return this;
	}
}

Object.defineProperty(Server.prototype, "listening", {
	configurable: true,
	get(this: Server): boolean {
		return this.address() !== null;
	},
});

export function createServer(
	options?: http.ServerOptions | http.RequestListener,
	requestListener?: http.RequestListener,
): Server {
	return typeof options === "function"
		? new Server(options)
		: new Server(options ?? {}, requestListener);
}

export default { ...http, ClientRequest, Server, createServer, get, request };
