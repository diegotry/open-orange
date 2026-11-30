// Written by `orange migrate deno`.
// The parts of the Deno namespace that Deno Deploy apps use, on the Workers API. Each file of the app
// that uses `Deno` imports it from here.
import { env as workerEnv } from "cloudflare:workers";

import { KvU64, openKv, startHandling } from "./kv.ts";

export interface ServeHandlerInfo {
	completed: Promise<void>;
	remoteAddr: { hostname: string; port: number; transport: "tcp" };
}

type ServeHandler = (request: Request, info: ServeHandlerInfo) => Response | Promise<Response>;
type ServeErrorHandler = (error: unknown) => Response | Promise<Response>;
type CronHandler = () => unknown;

interface ServeOptions {
	handler?: ServeHandler;
	onError?: ServeErrorHandler;
}

let serveHandler: ServeHandler | undefined;
let serveErrorHandler: ServeErrorHandler | undefined;
const cronHandlers = new Map<string, CronHandler[]>();
const envChanges = new Map<string, string | undefined>();

// Deno.serve(handler), Deno.serve(options, handler), and Deno.serve({ handler, ...options }). The
// Worker has one fetch handler, so the last call wins. Ports and hostnames do not apply.
function serve(first: ServeHandler | ServeOptions, second?: ServeHandler) {
	const options = typeof first === "function" ? {} : first;
	const handler = typeof first === "function" ? first : (second ?? first.handler);
	if (typeof handler !== "function") throw new TypeError("Deno.serve needs a handler function");
	serveHandler = handler;
	serveErrorHandler = options.onError;
	return {
		addr: { hostname: "0.0.0.0", port: 0, transport: "tcp" as const },
		finished: new Promise<void>(() => {}),
		ref() {},
		async shutdown() {},
		unref() {},
	};
}

const env = {
	get(name: string): string | undefined {
		if (envChanges.has(name)) return envChanges.get(name);
		const value = (workerEnv as Record<string, unknown>)[name];
		return typeof value === "string" ? value : undefined;
	},
	has(name: string): boolean {
		return env.get(name) !== undefined;
	},
	set(name: string, value: string): void {
		envChanges.set(name, String(value));
	},
	delete(name: string): void {
		envChanges.set(name, undefined);
	},
	toObject(): Record<string, string> {
		const values: Record<string, string> = {};
		for (const [name, value] of Object.entries(workerEnv as Record<string, unknown>)) {
			if (typeof value === "string") values[name] = value;
		}
		for (const [name, value] of envChanges) {
			if (value === undefined) delete values[name];
			else values[name] = value;
		}
		return values;
	},
};

// The schedule must be a string that is also in triggers.crons in wrangler.jsonc.
function cron(name: string, schedule: string | object, optionsOrHandler: object | CronHandler, maybeHandler?: CronHandler): Promise<void> {
	const handler = typeof optionsOrHandler === "function" ? optionsOrHandler : maybeHandler;
	if (typeof handler !== "function") throw new TypeError(`Deno.cron("${name}") needs a handler function`);
	if (typeof schedule !== "string") {
		console.error(`Deno.cron("${name}") does not run: write its schedule as a cron string and add it to triggers.crons in wrangler.jsonc.`);
		return Promise.resolve();
	}
	cronHandlers.set(schedule, [...(cronHandlers.get(schedule) ?? []), handler]);
	return Promise.resolve();
}

export const Deno = { cron, env, KvU64, openKv, serve };

/** The Worker for the app. A Deno.serve handler wins over the entry module's default `fetch` export, as with `deno run`. */
export function workerFor(app?: { fetch?: ServeHandler }) {
	return {
		async fetch(request: Request): Promise<Response> {
			startHandling();
			const handler = serveHandler ?? app?.fetch?.bind(app);
			if (handler === undefined) {
				return new Response("This app calls no Deno.serve() and exports no fetch handler.", { status: 500 });
			}
			const completed = Promise.withResolvers<void>();
			const info: ServeHandlerInfo = {
				completed: completed.promise,
				remoteAddr: { hostname: request.headers.get("cf-connecting-ip") ?? "127.0.0.1", port: 0, transport: "tcp" },
			};
			try {
				return await handler(request, info);
			} catch (error) {
				if (serveErrorHandler === undefined) throw error;
				return await serveErrorHandler(error);
			} finally {
				completed.resolve();
			}
		},

		async scheduled(controller: { cron: string }): Promise<void> {
			startHandling();
			await Promise.all((cronHandlers.get(controller.cron) ?? []).map((handler) => handler()));
		},
	};
}
