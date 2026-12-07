import { DurableObject } from "cloudflare:workers";

export class Counter extends DurableObject {
	async increment() {
		const count = ((await this.ctx.storage.get("count")) ?? 0) + 1;
		await this.ctx.storage.put("count", count);
		return count;
	}

	// Counts each run of call `id` before it waits `ms`, so a call that runs twice counts 2.
	async run(id, ms) {
		const runs = ((await this.ctx.storage.get(`run:${id}`)) ?? 0) + 1;
		await this.ctx.storage.put(`run:${id}`, runs);
		await new Promise((resolve) => setTimeout(resolve, ms));
		return runs;
	}

	async runs() {
		return Object.fromEntries(await this.ctx.storage.list({ prefix: "run:" }));
	}
}

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		const counter = env.COUNTER.getByName(url.searchParams.get("name") ?? "default");
		const ms = Number(url.searchParams.get("ms") ?? "0");
		if (url.pathname === "/keep-alive") return new Response("ok\n", { headers: { connection: "keep-alive" } });
		if (url.pathname === "/run") return Response.json({ runs: await counter.run(url.searchParams.get("id"), ms) });
		if (url.pathname === "/runs") return Response.json(await counter.runs());
		if (url.pathname === "/ws") {
			// The upgrade's waitUntil() calls the object only after `ms`.
			const [client, server] = Object.values(new WebSocketPair());
			server.accept();
			ctx.waitUntil(new Promise((resolve) => setTimeout(resolve, ms)).then(() => counter.increment()));
			return new Response(null, { status: 101, webSocket: client });
		}
		if (url.pathname !== "/slow") return Response.json({ count: await counter.increment() });
		// The headers go out at once, and the object call only after `ms`, so a test can stop the
		// runner while the request is in flight.
		const { readable, writable } = new TransformStream();
		const writer = writable.getWriter();
		const encoder = new TextEncoder();
		(async () => {
			await writer.write(encoder.encode("started\n"));
			await new Promise((resolve) => setTimeout(resolve, ms));
			await writer.write(encoder.encode(`${await counter.increment()}\n`));
			await writer.close();
		})().catch((error) => writer.abort(error));
		return new Response(readable, { headers: { "content-type": "text/plain" } });
	},
};
