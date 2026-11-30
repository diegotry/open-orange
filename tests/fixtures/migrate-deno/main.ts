import mime from "npm:mime@^4.0.0";

import { addNote, listNotes } from "@/notes.ts";

const kv = await Deno.openKv();
const greeting = Deno.env.get("GREETING") ?? "hello";

Deno.cron("count runs", "*/5 * * * *", async () => {
	await kv.atomic().sum(["cron-runs"], 1n).commit();
});

// Mondays at 09:00 UTC.
Deno.cron("weekly digest", "0 9 * * 1", async () => {
	await kv.set(["digest"], new Date().toISOString());
});

kv.listenQueue(async (message) => {
	await kv.set(["last-message"], message);
});

async function handler(request: Request, info: Deno.ServeHandlerInfo): Promise<Response> {
	const url = new URL(request.url);
	if (url.pathname === "/") {
		return Response.json({ greeting, remote: typeof info.remoteAddr.hostname });
	}
	if (url.pathname === "/notes" && request.method === "POST") {
		return Response.json(await addNote(kv, await request.text()), { status: 201 });
	}
	if (url.pathname === "/notes") {
		return Response.json(await listNotes(kv, Number(url.searchParams.get("limit") ?? 10)));
	}
	if (url.pathname === "/visits" && request.method === "POST") {
		await kv.atomic().sum(["visits"], 1n).commit();
	}
	if (url.pathname === "/visits") {
		const visits = await kv.get<Deno.KvU64>(["visits"]);
		return Response.json({ isU64: visits.value instanceof Deno.KvU64, visits: Number(visits.value?.value ?? 0n) });
	}
	if (url.pathname === "/flash" && request.method === "POST") {
		await kv.set(["flash"], await request.text(), { expireIn: Number(url.searchParams.get("ms")) });
		return new Response(null, { status: 204 });
	}
	if (url.pathname === "/flash") {
		return Response.json((await kv.get(["flash"])).value);
	}
	if (url.pathname === "/jobs") {
		const [runs, digest] = await kv.getMany<[Deno.KvU64, string]>([["cron-runs"], ["digest"]]);
		return Response.json({ cronRuns: Number(runs.value?.value ?? 0n), digest: digest.value !== null });
	}
	if (url.pathname.startsWith("/type/")) {
		return new Response(mime.getType(url.pathname.slice("/type/".length)) ?? "unknown");
	}
	if (url.pathname === "/about") {
		return new Response(await Deno.readTextFile("./static/about.txt"));
	}
	return new Response("Not Found", { status: 404 });
}

Deno.serve(handler);
