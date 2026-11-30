import { DurableObject } from "cloudflare:workers";

interface Env {
	API_KEY: string;
	BUCKET: R2Bucket;
	CACHE: KVNamespace;
	COUNTER: DurableObjectNamespace<Counter>;
	DB: D1Database;
	FEATURES: { search: boolean };
	GREETING: string;
	SELF: Fetcher;
}

export class Counter extends DurableObject {
	increment(): number {
		this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS hits (id INTEGER PRIMARY KEY AUTOINCREMENT)");
		this.ctx.storage.sql.exec("INSERT INTO hits DEFAULT VALUES");
		return this.ctx.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM hits").one().count;
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (pathname === "/vars") {
			return Response.json({ apiKey: env.API_KEY, features: env.FEATURES, greeting: env.GREETING });
		}
		if (pathname === "/kv") {
			await env.CACHE.put("key", "kv value");
			return new Response(await env.CACHE.get("key"));
		}
		if (pathname === "/d1") {
			await env.DB.exec("CREATE TABLE IF NOT EXISTS notes (body TEXT)");
			await env.DB.prepare("INSERT INTO notes (body) VALUES (?)").bind("d1 row").run();
			const row = await env.DB.prepare("SELECT body FROM notes LIMIT 1").first<{ body: string }>();
			return new Response(row?.body);
		}
		if (pathname === "/r2") {
			await env.BUCKET.put("object", "r2 value");
			return new Response(await (await env.BUCKET.get("object"))?.text());
		}
		if (pathname === "/counter") {
			return Response.json(await env.COUNTER.getByName("shared").increment());
		}
		if (pathname === "/service") {
			return env.SELF.fetch("https://self/vars");
		}
		return new Response("not found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
