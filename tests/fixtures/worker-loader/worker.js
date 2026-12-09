import { abortIsolate, DurableObject, WorkerEntrypoint } from "cloudflare:workers";

globalThis.parentMarker = "parent-only";

export class EngineUser extends DurableObject {
	// Loads a Worker that logs `id` every 20 ms, calls it once, and keeps no stub.
	async logTicker(id) {
		return this.env.LOADER.load(logTickerCode(id)).getEntrypoint().start(null);
	}
}

const filesystemCode = {
	compatibilityDate: "2026-09-03",
	mainModule: "main.js",
	modules: {
		"main.js": `
			import { createRequire } from "node:module";
			const fs = createRequire(import.meta.url)("fs");
			export default {
				write(path) { fs.writeFileSync(path, "dynamic secret"); return fs.readFileSync(path, "utf8"); },
				read(path) {
					try { return { content: fs.readFileSync(path, "utf8") }; } catch (error) { return { error: error.code ?? error.message }; }
				},
			};
		`,
	},
};

// Reports what a dynamic Worker can see of any other dynamic Worker: a file,
// a global, state on a class of Orange's runtime, process.env, the env of
// cloudflare:workers, and the VM's Worker roots. Then it leaves its own, and
// tries to change Orange's runtime, which every VM reads from the host. Each
// VM's child boots from one agentOS snapshot of that runtime, so it also
// reports random values that no other Worker may share.
const poolProbeCode = (id, globalOutbound) => ({
	compatibilityDate: "2026-09-03",
	mainModule: "main.js",
	env: { ["POOL_SECRET_" + id]: id },
	globalOutbound,
	modules: {
		"main.js": `
			import { createRequire } from "node:module";
			import { env as workersEnv } from "cloudflare:workers";
			const fs = createRequire(import.meta.url)("fs");
			const seenGlobal = globalThis.poolProbe ?? null;
			globalThis.poolProbe = ${JSON.stringify(id)};
			// Response is a class of Orange's runtime, not of Node.js.
			const seenRuntime = Response.prototype.poolProbe ?? null;
			Response.prototype.poolProbe = ${JSON.stringify(id)};
			export default {
				probe() {
					let file;
					try { file = fs.readFileSync("/tmp/pool-probe.txt", "utf8"); } catch (error) { file = error.code; }
					fs.writeFileSync("/tmp/pool-probe.txt", ${JSON.stringify(id)});
					let runtime;
					try { fs.writeFileSync("/open-orange/runtime/manifest.json", "{}"); runtime = "written"; } catch (error) { runtime = error.code; }
					return {
						env: Object.keys(process.env).filter((key) => key.startsWith("POOL_SECRET_")),
						file,
						global: seenGlobal,
						id: ${JSON.stringify(id)},
						random: [Math.random(), crypto.randomUUID()],
						runtime,
						runtimeState: seenRuntime,
						workerRoots: fs.readdirSync("/open-orange/workers").length,
						workersEnv: Object.keys(workersEnv).filter((key) => key.startsWith("POOL_SECRET_")),
					};
				},
			};
		`,
	},
});

const clockCode = {
	compatibilityDate: "2026-09-03",
	mainModule: "main.js",
	modules: {
		"main.js": `export default { read() { return { now: Date.now(), timeOrigin: performance.timeOrigin }; } };`,
	},
};

const loopbackCode = (globalOutbound) => ({
	compatibilityDate: "2026-09-03",
	mainModule: "main.js",
	modules: {
		"main.js": `
			import { createRequire } from "node:module";
			const net = createRequire(import.meta.url)("net");
			function connect(port) {
				return new Promise((resolve) => {
					const socket = net.connect({ host: "127.0.0.1", port });
					const timer = setTimeout(() => { socket.destroy(); resolve("timed out"); }, 3000);
					socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolve("connected"); });
					socket.once("error", (error) => { clearTimeout(timer); resolve(error.code ?? error.message); });
				});
			}
			export default {
				async probe(ports) {
					const results = {};
					for (const port of ports) {
						let fetched;
						try { fetched = "status " + (await fetch("http://127.0.0.1:" + port + "/")).status; } catch (error) { fetched = "failed"; }
						results[port] = { fetch: fetched, net: await connect(port) };
					}
					return results;
				},
			};
		`,
	},
	...(globalOutbound === undefined ? {} : { globalOutbound }),
});

export class Greeter extends WorkerEntrypoint {
	greet(name) {
		return `${this.ctx.props.greeting}, ${name}!`;
	}
}

// A Worker that logs `id` every 20 ms for as long as its process runs.
const logTickerCode = (id) => ({
	compatibilityDate: "2026-09-03",
	mainModule: "main.js",
	modules: {
		"main.js": `export default { start() { setInterval(() => console.log(${JSON.stringify(id)}), 20); return "started"; } };`,
	},
});

// A Worker with a counter and a call that sleeps.
const busyCounterCode = {
	compatibilityDate: "2026-09-03",
	mainModule: "main.js",
	modules: {
		"main.js": `
			import { WorkerEntrypoint } from "cloudflare:workers";
			let count = 0;
			export default class extends WorkerEntrypoint {
				increment() { return ++count; }
				async sleep(ms) { await new Promise((r) => setTimeout(r, ms)); }
			}
		`,
	},
};
let keptBusy;

// Counts the calls that ticking dynamic Workers make to this Worker.
let ticks = 0;
let keptTicker;
export class Ticker extends WorkerEntrypoint {
	tick() {
		ticks += 1;
	}
}

// A Worker that calls TICKER once in `start()`, then every 20 ms from a timer for as long as its
// process runs.
const tickerCode = (ticker) => ({
	compatibilityDate: "2026-09-03",
	mainModule: "main.js",
	modules: {
		"main.js": `export default { async start(_, env) { await env.TICKER.tick(); setInterval(() => void env.TICKER.tick().catch(() => {}), 20); return "started"; } };`,
	},
	env: { TICKER: ticker },
});

// Holds a dynamic Worker's call until /release.
export class Gate extends WorkerEntrypoint {
	wait() {
		held += 1;
		return gate;
	}
}

export class Outbound extends WorkerEntrypoint {
	fetch(request) {
		return new Response(`outbound saw ${new URL(request.url).pathname}`);
	}
}

const counterCode = {
	compatibilityDate: "2026-09-03",
	mainModule: "main.js",
	modules: {
		"main.js": `
			import { abortIsolate, WorkerEntrypoint } from "cloudflare:workers";
			let count = 0;
			export default class extends WorkerEntrypoint {
				increment() { return ++count; }
				crash() { process.exit(137); }
				abort() { abortIsolate("secret reason"); }
			}
		`,
	},
};

// Describes a value from the "values" route as JSON, so each side can show
// what it received.
function describeValues(v) {
	return {
		bytes: v.bytes instanceof Uint8Array ? [...v.bytes] : null,
		cycle: v.self === v,
		date: v.date instanceof Date ? v.date.toISOString() : null,
		edges: [Object.is(v.negZero, -0), Number.isNaN(v.nan), Object.hasOwn(v, "missing") && v.missing === undefined],
		error: [
			v.error instanceof TypeError,
			v.error.message,
			v.error.stack.startsWith("TypeError: outer"),
			v.error.cause instanceof RangeError,
			v.error.cause.message,
		],
		map: [...v.map].map(([key, entry]) => [
			key,
			typeof entry === "bigint" ? `${entry}n` : entry instanceof Date ? entry.toISOString() : entry,
		]),
		sharedBytes: v.sameBytes === v.bytes,
	};
}

// Receives a stream that a dynamic Worker sends, and hands its text to the route that waits.
const uploads = new Map();
export class Sink extends WorkerEntrypoint {
	async consume(stream) {
		let received;
		try {
			received = await new Response(stream).text();
		} catch (error) {
			received = `stream failed: ${error.message}`;
		}
		uploads.get(this.ctx.props.id)?.(received);
	}
}

// Answers at once and streams 10 lines into env.sink from ctx.waitUntil(), one every 300 ms.
const uploadCode = (sink) => ({
	compatibilityDate: "2026-09-03",
	mainModule: "main.js",
	env: { sink },
	modules: {
		"main.js": `
			export default {
				fetch(request, env, ctx) {
					let i = 0;
					const body = new ReadableStream({
						async pull(controller) {
							await new Promise((r) => setTimeout(r, 300));
							controller.enqueue(new TextEncoder().encode("line " + i + "\\n"));
							if (++i === 10) controller.close();
						},
					});
					ctx.waitUntil(env.sink.consume(body));
					return new Response("started");
				},
			};
		`,
	},
});

// Streams 10 lines, one every 300 ms, so the body outlasts a 1 s idle timeout.
const streamCode = {
	compatibilityDate: "2026-09-03",
	mainModule: "main.js",
	modules: {
		"main.js": `
			export default {
				fetch() {
					let i = 0;
					const body = new ReadableStream({
						async pull(controller) {
							await new Promise((r) => setTimeout(r, 300));
							controller.enqueue(new TextEncoder().encode("line " + i + "\\n"));
							if (++i === 10) controller.close();
						},
					});
					return new Response(body);
				},
			};
		`,
	},
};

// Returns a dynamic Worker's streamed response. With `drop`, the parent keeps no stub and
// collects garbage while the body streams, so the Worker is released mid-body.
async function streamThroughDynamicWorker(env, ctx, drop) {
	const response = await env.LOADER.load(streamCode).getEntrypoint().fetch("http://dynamic/stream");
	if (drop) {
		ctx.waitUntil(
			(async () => {
				for (let i = 0; i < 20; i++) {
					globalThis.gc();
					await new Promise((r) => setTimeout(r, 200));
				}
			})(),
		);
	}
	return response;
}

async function settle(promise) {
	try {
		return { value: await promise };
	} catch (error) {
		return { error: { message: error.message, name: error.name } };
	}
}

// A Wasm module that exports its memory, which starts with `data` in one data segment.
function wasmWithData(data) {
	const leb = (value) => {
		const out = [];
		do {
			let byte = value & 0x7f;
			value >>>= 7;
			if (value !== 0) byte |= 0x80;
			out.push(byte);
		} while (value !== 0);
		return out;
	};
	const memory = [0x01, 0x00, ...leb(Math.ceil(data.length / 65536))];
	const head = [
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
		0x05, ...leb(memory.length), ...memory,
		0x07, 0x07, 0x01, 0x03, 0x6d, 0x65, 0x6d, 0x02, 0x00,
	];
	const segment = [0x01, 0x00, 0x41, 0x00, 0x0b, ...leb(data.length)];
	const section = [0x0b, ...leb(segment.length + data.length)];
	const out = new Uint8Array(head.length + section.length + segment.length + data.length);
	out.set(head);
	out.set(section, head.length);
	out.set(segment, head.length + section.length);
	out.set(data, head.length + section.length + segment.length);
	return out;
}

const sleepCode = {
	compatibilityDate: "2026-09-03",
	mainModule: "main.js",
	modules: {
		"main.js": `export default { async sleep(ms) { await new Promise((r) => setTimeout(r, ms)); return ms; } };`,
	},
};

// A Worker whose call lasts until the parent opens the gate, so the Worker stays busy until then.
const gateCode = {
	compatibilityDate: "2026-09-03",
	mainModule: "main.js",
	modules: {
		"main.js": `export default { async hold(_, env) { await env.GATE.wait(); return "released"; } };`,
	},
};
let held = 0;
let openGate = () => undefined;
let gate = new Promise((resolve) => {
	openGate = resolve;
});

// A Worker that accepts a WebSocket.
const webSocketCode = {
	compatibilityDate: "2026-09-03",
	mainModule: "main.js",
	modules: {
		"main.js": `export default { fetch() { const [client, server] = Object.values(new WebSocketPair()); server.accept(); return new Response(null, { status: 101, webSocket: client }); } };`,
	},
};

const routes = {
	// One new Worker and one call. Its errors reach the runtime uncaught.
	async one(env) {
		return env.LOADER.load(sleepCode).getEntrypoint().sleep(0);
	},
	// One new Worker and one call, with the fields of its error.
	async caught(env) {
		try {
			return { value: await env.LOADER.load(sleepCode).getEntrypoint().sleep(0) };
		} catch (error) {
			return { error: { code: error.code, name: error.name, retryable: error.retryable } };
		}
	},
	// Loads a ticking Worker and calls it once. The stub stays referenced after this request, but
	// as on workerd it belongs to this request, so it stops holding the Worker when the request ends.
	async "tick-start"(env, ctx) {
		keptTicker = env.LOADER.load(tickerCode(ctx.exports.Ticker({ props: {} })));
		return keptTicker.getEntrypoint().start(null);
	},
	// A Durable Object loads a logging Worker and keeps no stub.
	async "do-log-ticker"(env, _ctx, request) {
		return env.ENGINE_USER.getByName("log-ticker").logTicker(new URL(request.url).searchParams.get("id"));
	},
	async collect() {
		for (let i = 0; i < 5; i++) {
			globalThis.gc();
			await new Promise((r) => setTimeout(r, 50));
		}
		return true;
	},
	// Keeps a stub whose call outlives this request.
	async "kept-busy"(env) {
		keptBusy = env.LOADER.load(busyCounterCode);
		void keptBusy.getEntrypoint().sleep(1500).catch(() => {});
		return "started";
	},
	// Calls the kept stub through an entrypoint that this request holds, before and after the call
	// from /kept-busy ends.
	async "kept-busy-again"() {
		const entrypoint = keptBusy.getEntrypoint();
		const first = await entrypoint.increment();
		await new Promise((r) => setTimeout(r, 2500));
		return [first, await entrypoint.increment()];
	},
	// Calls the stub that /tick-start kept, after the request that made it ended.
	async "tick-again"() {
		return keptTicker.getEntrypoint().start(null);
	},
	async ticks() {
		return ticks;
	},
	// One new Worker, busy in a call until /release. Its errors reach the runtime uncaught.
	async hold(env, ctx) {
		const code = { ...gateCode, env: { GATE: ctx.exports.Gate({ props: {} }) } };
		return env.LOADER.load(code).getEntrypoint().hold(null);
	},
	// How many Workers wait at the gate.
	async held() {
		return held;
	},
	async release() {
		openGate();
		held = 0;
		gate = new Promise((resolve) => {
			openGate = resolve;
		});
		return true;
	},
	// A loaded Worker keeps the stubs its code gave it, its globalOutbound and those in env, for as
	// long as it stays loaded, so a later request that reuses it reaches them too.
	async "kept-stubs"(env, ctx) {
		const worker = env.LOADER.get("kept-stubs", () => ({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": `
					import { WorkerEntrypoint } from "cloudflare:workers";
					export default class extends WorkerEntrypoint {
						async use() {
							const settle = (call) => call().then((value) => value, (error) => String(error));
							return [
								await settle(async () => (await fetch("http://outbound.test/x")).text()),
								await settle(() => this.env.greeter.greet("Ada")),
							];
						}
					}
				`,
			},
			env: { greeter: ctx.exports.Greeter({ props: { greeting: "Hello" } }) },
			globalOutbound: ctx.exports.Outbound({ props: {} }),
		}));
		return await worker.getEntrypoint().use();
	},
	// Module names are opaque keys, so a module and one named under it, `apps` and `apps/host`,
	// load side by side.
	async "nested-names"(env) {
		const worker = env.LOADER.get("nested-names", () => ({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": `
					import { WorkerEntrypoint } from "cloudflare:workers";
					import { a } from "apps";
					import { b } from "apps/host";
					export default class extends WorkerEntrypoint { sum() { return a + b; } }
				`,
				apps: { js: "export const a = 1;" },
				"apps/host": { js: "export const b = 2;" },
			},
		}));
		return await worker.getEntrypoint().sum();
	},
	// An entrypoint stub is an object that has every method name, as an RPC stub on workerd.
	async "stub-shape"(env) {
		const stub = env.LOADER.get("stub-shape", () => ({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": `
					import { WorkerEntrypoint } from "cloudflare:workers";
					export default class extends WorkerEntrypoint { ping() { return "pong"; } }
				`,
			},
		})).getEntrypoint();
		return { anyMethod: "anyMethod" in stub, ping: "ping" in stub, pinged: await stub.ping(), typeof: typeof stub };
	},
	async basic(env, ctx) {
		const worker = env.LOADER.get("basic", () => ({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": `
					import { WorkerEntrypoint } from "cloudflare:workers";
					import { suffix } from "./lib/util.js";
					export default {
						fetch(request, env) {
							// Stdout output that looks like an RPC frame must reach the
							// log, not the RPC session.
							console.log(JSON.stringify({ openOrangeWorkerLoaderRpc: '["abort",["error","Error","dynamic Worker stdout"]]' }));
							return new Response(new URL(request.url).pathname + " " + env.hello + suffix, {
								headers: { "x-dynamic": "yes" },
							});
						},
					};
					export class Named extends WorkerEntrypoint {
						async run(name) {
							return [this.ctx.props.label, await this.env.greeter.greet(name)];
						}
					}
				`,
				"lib/util.js": `export const suffix = "!";`,
			},
			env: { greeter: ctx.exports.Greeter({ props: { greeting: "Hello" } }), hello: 123 },
		}));
		const response = await worker.getEntrypoint().fetch("https://example.com/path");
		return {
			fetch: [response.status, response.headers.get("x-dynamic"), await response.text()],
			rpc: await worker.getEntrypoint("Named", { props: { label: "props" } }).run("Ada"),
		};
	},
	// A dynamic Worker generates an AES-GCM key from a dictionary literal and round-trips data with it.
	async crypto(env) {
		const worker = env.LOADER.get("crypto", () => ({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": `
					export default {
						async fetch() {
							const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
							const iv = crypto.getRandomValues(new Uint8Array(12));
							const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode("secret"));
							const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, sealed);
							return Response.json({ algorithm: key.algorithm, plaintext: new TextDecoder().decode(opened) });
						},
					};
				`,
			},
		}));
		const response = await worker.getEntrypoint().fetch("https://example.com/");
		return response.json();
	},
	// A dynamic Worker serves a node:http server through cloudflare:node.
	async http(env) {
		const worker = env.LOADER.get("http", () => ({
			compatibilityDate: "2026-09-03",
			compatibilityFlags: ["nodejs_compat"],
			mainModule: "main.js",
			modules: {
				"main.js": `
					import http from "node:http";
					import { httpServerHandler } from "cloudflare:node";
					const server = http.createServer((req, res) => {
						if (req.url === "/kinds") {
							res.writeHead(202);
							res.end(JSON.stringify({
								instances: [req instanceof http.IncomingMessage, res instanceof http.ServerResponse, server instanceof http.Server],
								statusMessage: res.statusMessage,
							}));
							return;
						}
						if (req.url === "/incoming") {
							// Node.js' own constructor, which subclasses such as OpenNext's call.
							const copy = new http.IncomingMessage(req.socket);
							res.end(JSON.stringify({ fields: [copy.method, copy.url, copy.headers], socket: copy.socket === req.socket }));
							return;
						}
						if (req.url === "/implicit") {
							// Next.js sends early hints, then flushes the head with _implicitHeader().
							res.writeEarlyHints({ link: "</style.css>; rel=preload" }, () => {
								res.statusCode = 203;
								res.setHeader("x-node", "implicit");
								res._implicitHeader();
								res.end("flushed");
							});
							return;
						}
						if (req.url === "/cookies") {
							res.setHeader("set-cookie", ["a=1", "b=2"]);
							res.end("cookies");
							return;
						}
						if (req.method === "POST") {
							const chunks = [];
							req.on("data", (chunk) => chunks.push(chunk));
							req.on("end", () => res.end("echo " + Buffer.concat(chunks).toString()));
							return;
						}
						res.writeHead(201, { "x-node": req.method + " " + req.url });
						res.write("hello ");
						res.end("node");
					});
					server.listen(8080);
					export default httpServerHandler({ port: 8080 });
				`,
			},
		})).getEntrypoint();
		const describe = async (response) => ({
			body: await response.text(),
			cookies: response.headers.getSetCookie(),
			header: response.headers.get("x-node"),
			status: response.status,
		});
		return {
			cookies: await describe(await worker.fetch("https://example.com/cookies")),
			get: await describe(await worker.fetch("https://example.com/hi?x=1")),
			implicit: await describe(await worker.fetch("https://example.com/implicit")),
			incoming: JSON.parse(await (await worker.fetch("https://example.com/incoming")).text()),
			kinds: JSON.parse(await (await worker.fetch("https://example.com/kinds")).text()),
			post: await describe(await worker.fetch("https://example.com/echo", { body: "ping", method: "POST" })),
		};
	},
	// A dynamic Worker runs an Express app that the test bundled and posted.
	async express(env, _ctx, request) {
		const app = await request.text();
		const worker = env.LOADER.load({
			compatibilityDate: "2026-09-03",
			compatibilityFlags: ["nodejs_compat"],
			mainModule: "main.js",
			modules: { "main.js": app },
		}).getEntrypoint();
		const describe = async (response) => ({
			body: await response.text(),
			cookies: response.headers.getSetCookie(),
			status: response.status,
			type: response.headers.get("content-type"),
		});
		return {
			cookies: await describe(await worker.fetch("https://example.com/cookies")),
			missing: await describe(await worker.fetch("https://example.com/missing")),
			post: await describe(
				await worker.fetch("https://example.com/echo", {
					body: JSON.stringify({ name: "Ada" }),
					headers: { "content-type": "application/json" },
					method: "POST",
				}),
			),
			user: await describe(await worker.fetch("https://example.com/users/42")),
		};
	},
	async isolation(env) {
		const worker = env.LOADER.load({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": `export default {
					inspect(_arg, env) {
						return {
							envKeys: Object.keys(env),
							marker: typeof globalThis.parentMarker,
							secret: process.env.SECRET ?? null,
						};
					},
				};`,
			},
			env: { given: "yes" },
		});
		return worker.getEntrypoint().inspect(null);
	},
	// A dynamic Worker with no outbound tries the network and a host file.
	async sandbox(env, _ctx, request) {
		const path = new URL(request.url).searchParams.get("path");
		const worker = env.LOADER.load({
			compatibilityDate: "2026-09-03",
			globalOutbound: null,
			mainModule: "main.js",
			modules: {
				"main.js": `
					import { createRequire } from "node:module";
					const fs = createRequire(import.meta.url)("fs");
					export default {
						async net() {
							try { await fetch("https://example.com/"); return "reached"; } catch (error) { return error.message; }
						},
						read(path) {
							try { return { content: fs.readFileSync(path, "utf8") }; } catch (error) { return { error: error.code ?? error.message }; }
						},
					};
				`,
			},
		}).getEntrypoint();
		return { net: await worker.net(null), read: await worker.read(path) };
	},
	async filesystem(env) {
		const path = "/tmp/open-orange-isolation.txt";
		const writer = env.LOADER.get("fs-writer", () => filesystemCode).getEntrypoint();
		const reader = env.LOADER.get("fs-reader", () => filesystemCode).getEntrypoint();
		const written = await writer.write(path);
		return { reader: await reader.read(path), writer: written };
	},
	// A dynamic Worker reads a project directory that the parent mounts read-only,
	// and writes to a mount without hostPath. Mounts that the runtime refuses
	// reject the call that loads the Worker.
	async mounts(env) {
		const code = (mounts) => () => ({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			mounts,
			modules: {
				"main.js": `
					import { createRequire } from "node:module";
					const fs = createRequire(import.meta.url)("fs");
					const attempt = (run) => { try { return run(); } catch (error) { return error.code ?? error.message; } };
					export default {
						probe() {
							return {
								read: fs.readFileSync("/data/hello.txt", "utf8"),
								readOnly: attempt(() => { fs.writeFileSync("/data/hello.txt", "changed"); return "written"; }) !== "written",
								scratch: fs.statSync("/scratch").isDirectory(),
							};
						},
					};
				`,
			},
		});
		const probe = (name, mounts) => settle(env.LOADER.get(name, code(mounts)).getEntrypoint().probe({}));
		return {
			mounted: await probe("mounted", [{ guestPath: "/data", hostPath: "mounted" }, { guestPath: "/scratch" }]),
			outside: await probe("outside", [{ guestPath: "/data", hostPath: ".." }]),
			reserved: await probe("reserved", [{ guestPath: "/open-orange/data" }]),
		};
	},
	// A dynamic Worker holds about 300 MiB of JavaScript heap, more than the agentOS default.
	async vmLimits(env) {
		const code = (vmLimits) => () => ({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			vmLimits,
			modules: {
				"main.js": `
					export default {
						grow() {
							const keep = [];
							for (let i = 0; i < 300; i++) keep.push(new Array(131072).fill(i));
							return keep.length;
						},
						// Busy for ms milliseconds of wall time, so about as much CPU time.
						burn(ms) {
							const end = Date.now() + ms;
							let spins = 0;
							while (Date.now() < end) spins++;
							return spins > 0;
						},
					};
				`,
			},
		});
		const grow = (name, vmLimits) => settle(env.LOADER.get(name, code(vmLimits)).getEntrypoint().grow({}));
		const burn = (name, vmLimits, ms) =>
			settle(env.LOADER.get(name, code(vmLimits)).getEntrypoint().burn(ms));
		return {
			defaults: await grow("heap-default", undefined),
			larger: await grow("heap-larger", { heapMb: 1024 }),
			overCap: await grow("heap-over-cap", { heapMb: 1_000_000 }),
			// More CPU time than the agentOS default cap of 30 s, which a dynamic Worker does not get. The
			// burn counts wall time, so it runs 6 s past the cap for a host that deschedules the VM.
			cpuUncapped: await burn("cpu-uncapped", undefined, 36_000),
			cpuCapped: await burn("cpu-capped", { cpuTimeMs: 1_000 }, 3_000),
		};
	},
	// Loads `n` dynamic Workers at once, alternating the VM network mode.
	async pool(env, _ctx, request) {
		const n = Number(new URL(request.url).searchParams.get("n"));
		const tag = crypto.randomUUID().slice(0, 8);
		return Promise.all(
			Array.from({ length: n }, (_, i) => {
				const code = poolProbeCode(`${tag}_${i}`, i % 2 === 0 ? null : undefined);
				return settle(env.LOADER.load(code).getEntrypoint().probe(null));
			}),
		);
	},
	// Two Workers loaded 1 s apart each read the clock, so a clock frozen into the
	// agentOS snapshot of Orange's runtime would show.
	async clock(env) {
		const read = async () => {
			const before = Date.now();
			const seen = await env.LOADER.load(clockCode).getEntrypoint().read(null);
			return { ...seen, after: Date.now(), before };
		};
		const first = await read();
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		return [first, await read()];
	},
	async loopback(env, _ctx, request) {
		const url = new URL(request.url);
		const ports = [Number(url.port), Number(url.searchParams.get("engine"))];
		return {
			blocked: await env.LOADER.load(loopbackCode(null)).getEntrypoint().probe(ports),
			network: await env.LOADER.load(loopbackCode(undefined)).getEntrypoint().probe(ports),
		};
	},
	async outbound(env) {
		const code = (globalOutbound) => ({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": `
					import { connect } from "cloudflare:sockets";
					export default {
						async fetch() { return fetch("http://127.0.0.1:9/"); },
						tryConnect() {
							try { connect("127.0.0.1:9"); return "connected"; } catch (error) { return error.message; }
						},
					};
				`,
			},
			...(globalOutbound === undefined ? {} : { globalOutbound }),
		});
		const blocked = env.LOADER.load(code(null)).getEntrypoint();
		return {
			connect: await blocked.tryConnect(null),
			fetch: await settle(blocked.fetch("https://example.com/")),
		};
	},
	async cache(env) {
		let loads = 0;
		const getCode = () => {
			loads += 1;
			return counterCode;
		};
		const first = env.LOADER.get("cache-a", getCode).getEntrypoint();
		const counts = [await first.increment(), await first.increment()];
		counts.push(await env.LOADER.get("cache-a", getCode).getEntrypoint().increment());
		counts.push(await env.LOADER.get("cache-b", getCode).getEntrypoint().increment());
		counts.push(await env.LOADER.get(null, getCode).getEntrypoint().increment());
		return { counts, loads };
	},
	// The parent keeps no stub and collects garbage while the dynamic Worker streams to it.
	async upload(env, ctx) {
		const id = crypto.randomUUID();
		const received = new Promise((resolve) => uploads.set(id, resolve));
		const response = await env.LOADER.load(uploadCode(ctx.exports.Sink({ props: { id } })))
			.getEntrypoint()
			.fetch("http://dynamic/upload");
		const started = await response.text();
		for (let i = 0; i < 50; i++) {
			const done = await Promise.race([received, new Promise((r) => setTimeout(() => r(undefined), 200))]);
			if (done !== undefined) return { received: done, started };
			globalThis.gc();
		}
		return { received: "timed out", started };
	},
	// Runs with ORANGE_WORKER_LOADER_MAX_WORKERS=2: more failed loads than the limit, then a load.
	async failedStarts(env) {
		const errors = [];
		for (let i = 0; i < 3; i++) {
			const getCode = () => {
				throw new Error(`no code for broken-${i}`);
			};
			errors.push(await settle(Promise.resolve().then(() => env.LOADER.get(`broken-${i}`, getCode).getEntrypoint().increment())));
		}
		const loaded = await settle(Promise.resolve().then(() => env.LOADER.load(counterCode).getEntrypoint().increment()));
		return { errors, loaded };
	},
	// Runs with ORANGE_WORKER_LOADER_MAX_WORKERS=2 and ORANGE_WORKER_LOADER_IDLE_TIMEOUT_MS=1500.
	// A Worker with its own idleTimeoutMs keeps its module state past the runtime idle timeout.
	async idleTimeout(env) {
		let loads = 0;
		const getCode = () => {
			loads += 1;
			return { ...counterCode, idleTimeoutMs: 60_000 };
		};
		const counts = [await env.LOADER.get("kept", getCode).getEntrypoint().increment()];
		await new Promise((resolve) => setTimeout(resolve, 2_500));
		counts.push(await env.LOADER.get("kept", getCode).getEntrypoint().increment());
		const invalid = await settle(Promise.resolve().then(() => env.LOADER.load({ ...counterCode, idleTimeoutMs: 0 }).getEntrypoint().increment()));
		return { counts, invalid, loads };
	},
	async eviction(env) {
		const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
		let loads = 0;
		const getCode = () => {
			loads += 1;
			return counterCode;
		};
		const named = [];
		named.push(await env.LOADER.get("idle", getCode).getEntrypoint().increment());
		named.push(await env.LOADER.get("idle", getCode).getEntrypoint().increment());
		const held = env.LOADER.load(counterCode).getEntrypoint();
		const heldCounts = [await held.increment()];
		await pause(2_500);
		named.push(await env.LOADER.get("idle", getCode).getEntrypoint().increment());
		heldCounts.push(await held.increment());

		const slowCode = {
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": `export default { async sleep(ms) { await new Promise((r) => setTimeout(r, ms)); return ms; } };`,
			},
		};
		const slow = [
			env.LOADER.load(slowCode).getEntrypoint().sleep(3_000),
			env.LOADER.load(slowCode).getEntrypoint().sleep(3_000),
		];
		const full = await settle(Promise.resolve().then(() => env.LOADER.load(counterCode)));
		const slept = await Promise.all(slow.map(settle));

		const sequential = [];
		for (let i = 0; i < 6; i++) {
			sequential.push(await env.LOADER.load(counterCode).getEntrypoint().increment());
		}
		// A call made in the same tick as a load() keeps its Worker from being stopped.
		const a = env.LOADER.load(counterCode).getEntrypoint();
		const b = env.LOADER.load(counterCode).getEntrypoint();
		await Promise.all([a.increment(), b.increment()]);
		const calls = [a.increment(), b.increment()];
		let sameTick;
		try {
			env.LOADER.load(counterCode);
			sameTick = "loaded";
		} catch (error) {
			sameTick = error.name;
		}
		const sameTickCalls = await Promise.all(calls.map(settle));
		return { full, heldCounts, loads, named, sameTick, sameTickCalls, sequential, slept };
	},
	// Calls made while the Worker still loads, one of them with a body larger than one
	// stdin write to its process, each get their own result.
	async pipelined(env) {
		const worker = env.LOADER.load({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": `
					export default {
						async fetch(request) {
							const body = await request.text();
							return new Response(new URL(request.url).pathname + ":" + body.length + ":" + body.slice(-3));
						},
						double(n) { return n * 2; },
					};
				`,
			},
		});
		const large = "x".repeat(3 * 1024 * 1024 - 3) + "end";
		const send = (path, body) =>
			worker.getEntrypoint().fetch(`http://x/${path}`, { body, method: "POST" }).then((response) => response.text());
		return await Promise.all([
			send("a", "one"),
			send("large", large),
			worker.getEntrypoint().double(21),
			send("b", "two"),
		]);
	},
	async syntax(env) {
		const worker = env.LOADER.get("syntax", () => ({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: { "main.js": "export default {\n  greet( {\n};" },
		}));
		return settle(worker.getEntrypoint().greet("x"));
	},
	// fetch() sent right behind load(), before the Worker has failed to start.
	async "syntax-fetch"(env) {
		const worker = env.LOADER.load({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: { "main.js": "export default {\n  fetch( {\n};" },
		});
		return settle(worker.getEntrypoint().fetch("http://x/").then((response) => response.text()));
	},
	async unsupported(env) {
		const staticImport = env.LOADER.load({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": `import "./lib.js";\nexport default { ping() { return "pong"; } };`,
				"lib.js": `import { thing } from "cloudflare:nope";\nexport { thing };`,
			},
		});
		const dynamicImport = env.LOADER.load({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": `export default { async load() { await import("cloudflare:nope"); } };`,
			},
		});
		return {
			dynamic: await settle(dynamicImport.getEntrypoint().load(null)),
			static: await settle(staticImport.getEntrypoint().ping(null)),
		};
	},
	async crash(env) {
		const worker = env.LOADER.get("crash", () => counterCode).getEntrypoint();
		await worker.increment();
		const crashed = await settle(worker.crash());
		const reloaded = env.LOADER.get("crash", () => counterCode).getEntrypoint();
		return { afterReload: await reloaded.increment(), crashed };
	},
	async namedOnly(env) {
		const worker = env.LOADER.get("named-only", () => ({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": `
					import { WorkerEntrypoint } from "cloudflare:workers";
					export class Named extends WorkerEntrypoint {
						ping() { return "named"; }
					}
				`,
			},
		}));
		return await worker.getEntrypoint("Named").ping();
	},
	async abort(env) {
		const worker = env.LOADER.get("abort", () => counterCode).getEntrypoint();
		await worker.increment();
		const aborted = await settle(worker.abort());
		const reloaded = env.LOADER.get("abort", () => counterCode).getEntrypoint();
		const parent = await settle(Promise.resolve().then(() => abortIsolate("parent")));
		return { afterReload: await reloaded.increment(), aborted, parent };
	},
	async modules(env) {
		const wasm = new Uint8Array([
			0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f,
			0x01, 0x7f, 0x03, 0x02, 0x01, 0x00, 0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
			0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
		]);
		const worker = env.LOADER.load({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": {
					js: `
						import text from "./a.txt";
						import json from "./b.json";
						import cjs from "./c.cjs";
						import data from "./d.bin";
						import wasm from "./e.wasm";
						export default {
							async read() {
								const instance = await WebAssembly.instantiate(wasm);
								const computed = await import(["./a", "txt"].join("."));
								return [text, json.value, cjs.greet("Bo"), new TextDecoder().decode(data), instance.exports.add(2, 3), computed.default];
							},
						};
					`,
				},
				"a.txt": { text: "text" },
				"b.json": { json: { value: 42 } },
				"c.cjs": {
					cjs: "const { prefix } = require('./lib/prefix.cjs');\nmodule.exports = { greet: (name) => prefix + name };",
				},
				"lib/prefix.cjs": { cjs: "module.exports = { prefix: 'cjs ' };" },
				"d.bin": { data: new TextEncoder().encode("data") },
				"e.wasm": { wasm },
			},
		});
		return worker.getEntrypoint().read(null);
	},
	// Kitesurf's page script imports its page modules this way: by a name that is not relative, such
	// as a URL, with import() built by the AsyncFunction constructor.
	async "computed-imports"(env) {
		const worker = env.LOADER.load({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": `
					import * as relNamespace from "./rel.js";
					const load = new (async () => {}).constructor("name", "return await import(name);");
					export default {
						async read() {
							const url = await load("https://a.invalid/b.js");
							const rel = await load("rel.js");
							const nested = await load(["dir", "nested.js"].join("/"));
							const text = await load("a.txt");
							const cjs = await load("c.cjs");
							return [url.value, rel.value, nested.default, text.default, cjs.default, rel === relNamespace];
						},
					};
				`,
				"https://a.invalid/b.js": "export const value = 'url';",
				"rel.js": "export const value = 'rel';",
				"dir/nested.js": "export default 'nested';",
				"a.txt": { text: "text" },
				"c.cjs": { cjs: "module.exports = 'cjs';" },
			},
		});
		return worker.getEntrypoint().read(null);
	},
	// Wasm and data modules past agentOS's 16 MiB file message, in two Workers.
	async "large-modules"(env) {
		const size = 20 * 1024 * 1024;
		const data = new Uint8Array(size).fill(1);
		data[size - 1] = 7;
		const text = `${"a".repeat(size - 1)}z`;
		const json = { padding: "a".repeat(size), field: "last" };
		const load = () =>
			env.LOADER.load({
				compatibilityDate: "2026-09-03",
				mainModule: "main.js",
				modules: {
					"main.js": `
						import wasm from "./big.wasm";
						import data from "./big.bin";
						import text from "./big.txt";
						import json from "./big.json";
						export default {
							async read() {
								const { exports } = await WebAssembly.instantiate(wasm);
								const memory = new Uint8Array(exports.mem.buffer);
								const bytes = new Uint8Array(data);
								return {
									data: [bytes.length, bytes[${size - 1}]],
									json: json.field,
									text: [text.length, text.at(-1)],
									wasm: [memory[0], memory[${size - 1}]],
								};
							},
						};
					`,
					"big.wasm": { wasm: wasmWithData(data) },
					"big.bin": { data },
					"big.txt": { text },
					"big.json": { json },
				},
			}).getEntrypoint().read(null);
		return [await load(), await load()];
	},
	async "wasm-exceptions"(env) {
		// The module of agentOS's exnref test: `catch_ref` catches a thrown tag as
		// an exnref, `throw_ref` rethrows it, and the outer `catch` returns its
		// payload, 42. The dynamic Worker compiles the bytes itself, so a runtime
		// without exnref returns the CompileError instead of failing to load.
		// https://github.com/rivet-dev/agentos/blob/794ddb2f33a960c5eafa4ab7aa0409febc1a130c/crates/execution/tests/javascript_v8.rs#L6027-L6036
		const wasm = new Uint8Array([
			0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0e, 0x03, 0x60, 0x01, 0x7f, 0x00,
			0x60, 0x00, 0x01, 0x7f, 0x60, 0x00, 0x02, 0x7f, 0x69, 0x03, 0x02, 0x01, 0x01, 0x0d, 0x03,
			0x01, 0x00, 0x00, 0x07, 0x11, 0x01, 0x0d, 0x72, 0x65, 0x74, 0x68, 0x72, 0x6f, 0x77, 0x43,
			0x61, 0x75, 0x67, 0x68, 0x74, 0x00, 0x00, 0x0a, 0x1e, 0x01, 0x1c, 0x00, 0x02, 0x7f, 0x1f,
			0x7f, 0x01, 0x00, 0x00, 0x00, 0x02, 0x02, 0x1f, 0x40, 0x01, 0x01, 0x00, 0x00, 0x41, 0x2a,
			0x08, 0x00, 0x0b, 0x00, 0x0b, 0x0a, 0x0b, 0x0b, 0x0b,
		]);
		const worker = env.LOADER.load({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": {
					js: `
						import bytes from "./exceptions.bin";
						export default {
							async run() {
								try {
									const { instance } = await WebAssembly.instantiate(bytes);
									return instance.exports.rethrowCaught();
								} catch (error) {
									return error.name + ": " + error.message;
								}
							},
						};
					`,
				},
				"exceptions.bin": { data: wasm },
			},
		});
		return worker.getEntrypoint().run(null);
	},
	async values(env) {
		const worker = env.LOADER.load({
			compatibilityDate: "2026-09-03",
			mainModule: "main.js",
			modules: {
				"main.js": `
					${describeValues.toString()}
					export default {
						echo(value) { return { echo: value, seen: describeValues(value) }; },
					};
				`,
			},
		});
		const bytes = new Uint8Array([1, 2, 250]);
		const value = {
			bytes,
			date: new Date(Date.UTC(2026, 0, 2)),
			error: new TypeError("outer", { cause: new RangeError("inner") }),
			map: new Map([
				["big", 2n ** 70n],
				[7, new Date(0)],
			]),
			missing: undefined,
			nan: Number.NaN,
			negZero: -0,
			sameBytes: bytes,
		};
		value.self = value;
		const { echo, seen } = await worker.getEntrypoint().echo(value);
		return { child: seen, parent: describeValues(echo) };
	},
};

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		if (url.pathname === "/stream") {
			return streamThroughDynamicWorker(env, ctx, url.searchParams.get("drop") === "1");
		}
		if (url.pathname === "/ws") return env.LOADER.load(webSocketCode).getEntrypoint().fetch(request);
		const route = routes[url.pathname.slice(1)];
		if (route === undefined) return new Response("not found", { status: 404 });
		return Response.json(await route(env, ctx, request));
	},
};
