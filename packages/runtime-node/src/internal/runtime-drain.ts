import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

/**
 * The readiness check for a load balancer: 200 while the runtime serves, and 503 from its stop
 * signal on. Cloudflare serves every `/cdn-cgi/` path itself, so no Worker owns this one.
 * https://developers.cloudflare.com/fundamentals/reference/cdn-cgi-endpoint/
 */
export const readinessPath = "/cdn-cgi/orange/ready";

export function isReadinessCheck(incoming: IncomingMessage): boolean {
	if (incoming.method !== "GET" && incoming.method !== "HEAD") return false;
	const url = incoming.url ?? "/";
	return url === readinessPath || url.startsWith(`${readinessPath}?`);
}

export function writeReadiness(outgoing: ServerResponse, draining: boolean): void {
	if (draining) outgoing.shouldKeepAlive = false;
	outgoing.writeHead(draining ? 503 : 200, {
		"cache-control": "no-store",
		"content-type": "text/plain; charset=utf-8",
	});
	outgoing.end(draining ? "draining\n" : "ready\n");
}

/**
 * The requests that a stopping runtime finishes before it closes its actor clients. From the stop
 * signal on, each connection closes after its last response, so a client's next request opens a new
 * connection, which its load balancer sends to a node that is ready.
 */
export class RuntimeDrain {
	#draining = false;
	// When the last request arrived, or the stop signal if no request came after it.
	#lastArrival = 0;
	readonly #closeIdleConnections: () => void;
	// Responses whose connection may stay open after them.
	readonly #keptAlive = new Set<ServerResponse>();
	// The newest response of each connection. Only it closes the connection: Node.js drops the
	// requests pipelined behind a response that closes it.
	readonly #newest = new WeakMap<Socket, ServerResponse>();
	// The responses that close their connection for the drain, with the keep-alive they had.
	readonly #closing = new WeakMap<ServerResponse, boolean>();
	readonly #work = new Set<Promise<unknown>>();

	constructor(closeIdleConnections: () => void) {
		this.#closeIdleConnections = closeIdleConnections;
	}

	get draining(): boolean {
		return this.#draining;
	}

	/** Runs as a request that the readiness check does not answer arrives, such as a WebSocket upgrade. */
	arrived(): void {
		this.#lastArrival = Date.now();
	}

	/** Runs as each request arrives. */
	admit(response: ServerResponse): void {
		this.arrived();
		const socket = response.req.socket;
		const older = this.#newest.get(socket);
		this.#newest.set(socket, response);
		if (this.#draining) {
			// This request came behind the older response, so that one keeps the connection open for it.
			if (older !== undefined) this.#keepOpen(older);
			this.#closeAfter(response);
			return;
		}
		this.#keptAlive.add(response);
		response.once("close", () => {
			this.#keptAlive.delete(response);
			// A response that started before the stop signal leaves an idle connection behind.
			if (this.#draining) setImmediate(this.#closeIdleConnections);
		});
	}

	/** Work that needs the runtime's actor clients: a request, and its waitUntil() promises. */
	track(work: Promise<unknown>): void {
		this.#work.add(work);
		// A rejection stays unhandled, so the runtime reports it as before.
		void work.finally(() => this.#work.delete(work));
	}

	begin(): void {
		this.#draining = true;
		this.#lastArrival = Date.now();
		for (const response of this.#keptAlive) {
			if (this.#newest.get(response.req.socket) === response) this.#closeAfter(response);
		}
		this.#closeIdleConnections();
	}

	// Node.js closes the connection after this response. The header replaces a Worker's
	// `Connection: keep-alive`, which would turn keep-alive back on.
	#closeAfter(response: ServerResponse): void {
		if (response.headersSent) return;
		this.#closing.set(response, response.shouldKeepAlive);
		response.shouldKeepAlive = false;
		response.setHeader("connection", "close");
	}

	#keepOpen(response: ServerResponse): void {
		const keepAlive = this.#closing.get(response);
		if (keepAlive === undefined || response.headersSent) return;
		this.#closing.delete(response);
		response.shouldKeepAlive = keepAlive;
		response.setHeader("connection", keepAlive ? "keep-alive" : "close");
	}

	/** Resolves when the tracked work has settled, including work that starts while it waits. */
	async settled(): Promise<void> {
		while (this.#work.size > 0) await Promise.allSettled([...this.#work]);
	}

	/**
	 * Resolves when no request has arrived for `quietMs` since the stop signal, or at `deadline`
	 * (epoch milliseconds). A readiness check does not count: the load balancer sends it to learn
	 * that this runtime stops, and a request shows that it has not learned yet.
	 */
	async quiet(quietMs: number, deadline: number): Promise<void> {
		for (;;) {
			const until = Math.min(this.#lastArrival + quietMs, deadline);
			const remaining = until - Date.now();
			if (remaining <= 0) return;
			await delay(remaining);
		}
	}
}
