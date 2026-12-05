import { DurableObject } from "cloudflare:workers";

export class Counter extends DurableObject {
	async increment() {
		const count = (this.ctx.storage.kv.get("count") ?? 0) + 1;
		this.ctx.storage.kv.put("count", count);
		return count;
	}
}

// GET /fetch?url=<url> fetches the URL and returns the response body, or the error it caught.
// GET /durable-object?name=<name> increments that Counter and returns the count.
export default {
	async fetch(incoming, env) {
		const url = new URL(incoming.url);
		if (url.pathname === "/durable-object") {
			return Response.json({ count: await env.COUNTER.getByName(url.searchParams.get("name")).increment() });
		}
		if (url.pathname !== "/fetch") return new Response("ready");
		try {
			const response = await fetch(url.searchParams.get("url"));
			return Response.json({ body: await response.text() });
		} catch (error) {
			return Response.json({ error: { name: error.name, message: error.message } });
		}
	},
};
