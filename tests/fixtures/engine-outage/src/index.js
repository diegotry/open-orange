import { DurableObject } from "cloudflare:workers";

export class Counter extends DurableObject {
	async visit() {
		return await this.#increment("visits");
	}

	async fetches() {
		return (await this.ctx.storage.get("fetches")) ?? 0;
	}

	// `/echo/` answers with the body it read. Every other fetch() counts itself and answers 503.
	async fetch(request) {
		if (new URL(request.url).pathname.startsWith("/echo/")) {
			return new Response(`echo ${await this.#increment("echoes")}: ${await request.text()}`);
		}
		const fetches = await this.#increment("fetches");
		return new Response(`busy after ${fetches} fetches`, { status: 503 });
	}

	async #increment(name) {
		const value = ((await this.ctx.storage.get(name)) ?? 0) + 1;
		await this.ctx.storage.put(name, value);
		return value;
	}
}

export default {
	async fetch(request, env) {
		const [, route, name] = new URL(request.url).pathname.split("/");
		// Enough retries to outlast an Engine restart.
		const retry = { maxRetries: 10, timeoutMs: 60_000 };
		if (route === "give-up") {
			// A call without retries, and a call made after it, which the object runs only after it.
			const calls = await Promise.allSettled([
				env.COUNTER.getByName(name, { retry: { maxRetries: 0 } }).visit(),
				env.COUNTER.getByName(name, { retry }).visit(),
			]);
			return Response.json(calls.map((call) => call.value ?? { retryable: call.reason.retryable }));
		}
		const stub = env.COUNTER.getByName(name, { retry });
		if (route === "visit") return Response.json({ visits: await stub.visit() });
		if (route === "fetches") return Response.json({ fetches: await stub.fetches() });
		// The request's body is a ReadableStream.
		if (route === "unavailable" || route === "echo") return await stub.fetch(request);
		return new Response("not found", { status: 404 });
	},
};
