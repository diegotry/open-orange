// The undici dispatcher for a Worker's outbound fetch(). It connects with Happy Eyeballs, then
// hands https sockets to undici's own connector, which adds TLS with the same SNI, ALPN, session
// cache and keep-alive as undici's default dispatcher. With a proxy variable set, requests go
// through the proxy instead, except those to the Rivet Engine.

import type { Socket } from "node:net";
import { Agent, buildConnector, type Dispatcher, EnvHttpProxyAgent, errors } from "undici";

import { connectHappyEyeballs } from "./happy-eyeballs.js";
import { proxyUrlsFromEnvironment } from "./proxy-variables.js";

// undici's default `connectTimeout`. This one timer covers DNS, every attempt and the TLS
// handshake, so undici's own connector timer is off.
const connectTimeoutMs = 10_000;
// undici's default for plain-text sockets.
const plainTextHighWaterMark = 64 * 1024;
const keepAliveInitialDelayMs = 60_000;

const tlsConnector = buildConnector({ timeout: 0 });

function connectWorkerFetch(options: buildConnector.Options, callback: buildConnector.Callback): void {
	const { hostname, protocol } = options;
	const secure = protocol === "https:";
	const port = Number(options.port) || (secure ? 443 : 80);
	const abort = new AbortController();
	let connected: Socket | undefined;
	let finished = false;
	const finish = (...result: Parameters<buildConnector.Callback>): void => {
		if (finished) {
			result[1]?.destroy();
			return;
		}
		finished = true;
		clearTimeout(timer);
		callback(...result);
	};
	// The same error undici's connector gives when its timer fires.
	const timer = setTimeout(() => {
		const error = new errors.ConnectTimeoutError(
			`Connect Timeout Error (attempted address: ${hostname}:${port}, timeout: ${connectTimeoutMs}ms)`,
		);
		abort.abort(error);
		connected?.destroy(error);
		finish(error, null);
	}, connectTimeoutMs);
	connectHappyEyeballs({
		host: hostname,
		highWaterMark: secure ? undefined : plainTextHighWaterMark,
		port,
		signal: abort.signal,
	}).then(
		(socket) => {
			if (finished) {
				socket.destroy();
				return;
			}
			connected = socket;
			if (secure) {
				tlsConnector({ ...options, httpSocket: socket }, finish);
				return;
			}
			socket.setKeepAlive(true, keepAliveInitialDelayMs).setNoDelay(true);
			finish(null, socket);
		},
		(error: Error) => finish(error, null),
	);
}

const directDispatcher = new Agent({ connect: connectWorkerFetch });

// The origins of the Rivet Engine. RivetKit and Orange call the Engine API and the actor gateway
// with the global fetch(), which is the Worker's. That traffic is Orange's own, so it connects
// directly whatever the proxy variables say. A Worker's fetch() to the Engine does too.
const rivetEngineOrigins = new Set<string>();

export function connectDirectlyToRivetEngine(endpoint: string): void {
	rivetEngineOrigins.add(new URL(endpoint).origin);
}

function isRivetEngineOrigin(origin: string | URL | undefined): boolean {
	if (origin === undefined || rivetEngineOrigins.size === 0) return false;
	return rivetEngineOrigins.has(new URL(origin).origin);
}

// EnvHttpProxyAgent sends each request through the proxy for its scheme, or direct for a host in
// NO_PROXY. Without an https proxy, https uses the http proxy. Only the direct requests use
// `connect`; the proxy's own agent replaces it. fetch() dispatches each redirect hop on its own,
// so the Engine check runs for each hop's origin. Undefined without a proxy variable.
function createProxyDispatcher(): Dispatcher | undefined {
	const { httpProxy, httpsProxy } = proxyUrlsFromEnvironment();
	if (httpProxy === undefined && httpsProxy === undefined) return undefined;
	const proxy = new EnvHttpProxyAgent({
		connect: connectWorkerFetch,
		...(httpProxy === undefined ? {} : { httpProxy }),
		...(httpsProxy === undefined ? {} : { httpsProxy }),
	});
	return proxy.compose(
		(dispatch) => (options, handler) =>
			isRivetEngineOrigin(options.origin) ? directDispatcher.dispatch(options, handler) : dispatch(options, handler),
	);
}

let dispatcher: Dispatcher | undefined;

// The runtime calls this at startup, so a malformed proxy variable stops it before the first
// request, with an error that names the variable.
export function workerFetchDispatcher(): Dispatcher {
	dispatcher ??= createProxyDispatcher() ?? directDispatcher;
	return dispatcher;
}
