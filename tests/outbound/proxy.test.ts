import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { glob, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { copyProject, repositoryRoot, startOrangeDev, type RunningOrangeDev, type TemporaryProject } from "../harness/orange-dev.js";

// Only the proxy can resolve this hostname, as in a network whose only way out is the proxy.
const proxiedHost = "proxied.test";
// NO_PROXY names this hostname. The Worker resolves it, and refusedHost, through
// tests/harness/test-hosts.ts.
const directHost = "direct.test";
// The proxy refuses to open a tunnel to this hostname, which the Worker could reach directly.
const refusedHost = "refused.test";

interface RecordingProxy {
	origin: string;
	// The CONNECT targets (`host:port`) and forwarded requests (`GET http://host:port/`) it got.
	seen: string[];
	close(): Promise<void>;
}

// An HTTP proxy that tunnels CONNECT requests and forwards absolute-URL requests to 127.0.0.1,
// whatever the hostname.
async function startRecordingProxy(): Promise<RecordingProxy> {
	const seen: string[] = [];
	const tunnels = new Set<Socket>();
	const server = createHttpServer((request, response) => {
		seen.push(`${request.method} ${request.url}`);
		const target = new URL(request.url ?? "");
		const forwarded = httpRequest(
			{ headers: request.headers, host: "127.0.0.1", method: request.method, path: `${target.pathname}${target.search}`, port: target.port },
			(upstream) => {
				response.writeHead(upstream.statusCode ?? 502, upstream.headers);
				upstream.pipe(response);
			},
		);
		forwarded.on("error", () => response.destroy());
		request.pipe(forwarded);
	});
	server.on("connect", (request, client: Socket, head: Buffer) => {
		seen.push(request.url ?? "");
		tunnels.add(client);
		client.once("close", () => tunnels.delete(client));
		const target = new URL(`http://${request.url}`);
		if (target.hostname === refusedHost) {
			client.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
			return;
		}
		const upstream = connect({ host: "127.0.0.1", port: Number(target.port) }, () => {
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			upstream.write(head);
			upstream.pipe(client).pipe(upstream);
		});
		upstream.on("error", () => client.destroy());
		client.on("error", () => upstream.destroy());
	});
	await listen(server);
	return {
		origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		seen,
		async close() {
			for (const tunnel of tunnels) tunnel.destroy();
			server.closeAllConnections();
			await close(server);
		},
	};
}

async function listen(server: Server): Promise<number> {
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen({ host: "127.0.0.1", port: 0 }, resolve);
	});
	return (server.address() as AddressInfo).port;
}

function close(server: Server): Promise<void> {
	return new Promise((resolve) => server.close(() => resolve()));
}

// `/redirect?to=<url>` redirects to the URL. Any other path answers with the scheme and host.
function respond(scheme: string, request: IncomingMessage, response: ServerResponse): void {
	const to = new URL(request.url ?? "/", "http://host").searchParams.get("to");
	if (to !== null) {
		response.writeHead(302, { location: to }).end();
		return;
	}
	response.end(`${scheme} ${request.headers.host}`);
}

let certificates: string;
// Each variable points to a proxy of its own, so a test sees which one a request went through.
let httpsProxy: RecordingProxy;
let httpProxy: RecordingProxy;
let httpsServer: Server;
let httpsPort: number;
let httpServer: Server;
let httpPort: number;
let project: TemporaryProject;
let dev: RunningOrangeDev;

before(async () => {
	// A certificate for every hostname, which the Worker trusts through NODE_EXTRA_CA_CERTS.
	certificates = await mkdtemp(join(tmpdir(), "orange-outbound-proxy-"));
	execFileSync("openssl", [
		"req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${proxiedHost}`,
		"-addext", `subjectAltName=DNS:${proxiedHost},DNS:${directHost},DNS:${refusedHost}`,
		"-keyout", join(certificates, "key.pem"), "-out", join(certificates, "certificate.pem"),
	], { stdio: "ignore" });
	const tls = { cert: await readFile(join(certificates, "certificate.pem")), key: await readFile(join(certificates, "key.pem")) };
	httpsServer = createHttpsServer(tls, (request, response) => respond("https", request, response));
	httpsPort = await listen(httpsServer);
	httpServer = createHttpServer((request, response) => respond("http", request, response));
	httpPort = await listen(httpServer);
	httpsProxy = await startRecordingProxy();
	httpProxy = await startRecordingProxy();
	project = await copyProject(join(repositoryRoot, "tests", "fixtures", "outbound-proxy"));
	dev = await startOrangeDev(project.directory, "wrangler.jsonc", {
		environment: {
			HTTPS_PROXY: httpsProxy.origin,
			HTTP_PROXY: httpProxy.origin,
			NO_PROXY: directHost,
			NODE_EXTRA_CA_CERTS: join(certificates, "certificate.pem"),
			NODE_OPTIONS: `--import=${join(repositoryRoot, "tests", "harness", "test-hosts.ts")}`,
			ORANGE_TEST_HOSTS: JSON.stringify({ [directHost]: ["127.0.0.1"], [refusedHost]: ["127.0.0.1"] }),
		},
	});
	assert.equal(await (await fetch(dev.origin)).text(), "ready");
});

after(async () => {
	await dev?.close();
	await project?.dispose();
	await httpsProxy?.close();
	await httpProxy?.close();
	if (httpsServer !== undefined) await close(httpsServer);
	if (httpServer !== undefined) await close(httpServer);
	if (certificates !== undefined) await rm(certificates, { force: true, recursive: true });
});

function fetchFromWorker(url: string): Promise<unknown> {
	return dev.json(`/fetch?url=${encodeURIComponent(url)}`);
}

function sawHost(proxy: RecordingProxy, host: string): boolean {
	return proxy.seen.some((entry) => entry.includes(host));
}

function proxiesSaw(): string {
	return `HTTPS_PROXY saw ${JSON.stringify(httpsProxy.seen)}, HTTP_PROXY saw ${JSON.stringify(httpProxy.seen)}`;
}

test("fetch() over https tunnels through the HTTPS_PROXY proxy to a host that only it can resolve", { timeout: 60_000 }, async () => {
	const host = `${proxiedHost}:${httpsPort}`;
	assert.deepEqual(await fetchFromWorker(`https://${host}/`), { body: `https ${host}` });
	assert.ok(httpsProxy.seen.includes(host), proxiesSaw());
	assert.ok(!sawHost(httpProxy, host), proxiesSaw());
});

test("fetch() over http sends the request to the HTTP_PROXY proxy", { timeout: 60_000 }, async () => {
	const host = `${proxiedHost}:${httpPort}`;
	assert.deepEqual(await fetchFromWorker(`http://${host}/`), { body: `http ${host}` });
	assert.ok(httpProxy.seen.includes(`GET http://${host}/`), proxiesSaw());
	assert.ok(!sawHost(httpsProxy, host), proxiesSaw());
});

test("fetch() connects to a NO_PROXY host directly", { timeout: 60_000 }, async () => {
	const host = `${directHost}:${httpsPort}`;
	assert.deepEqual(await fetchFromWorker(`https://${host}/`), { body: `https ${host}` });
	assert.ok(!sawHost(httpsProxy, directHost) && !sawHost(httpProxy, directHost), proxiesSaw());
});

test("fetch() rejects, and does not connect directly, when the HTTPS_PROXY proxy refuses the tunnel", { timeout: 60_000 }, async () => {
	const host = `${refusedHost}:${httpsPort}`;
	assert.deepEqual(await fetchFromWorker(`https://${host}/`), {
		error: { name: "TypeError", message: "fetch failed" },
	});
	assert.ok(httpsProxy.seen.includes(host), proxiesSaw());
	assert.ok(!sawHost(httpProxy, refusedHost), proxiesSaw());
});

// NO_PROXY names only directHost, not the local Engine on 127.0.0.1. The proxies forward to
// 127.0.0.1 too, so only what they saw shows whether the Engine calls went through them.
// RivetKit's native startup requests (`/health`, `PUT /pools`) read the proxy variables on their
// own, so this checks what the Durable Object calls send, and Orange's own Engine readiness check
// at startup (`/actors/names`).
test("a Durable Object call reaches the Engine directly, not through the proxies", { timeout: 60_000 }, async () => {
	const seenBefore = { http: httpProxy.seen.length, https: httpsProxy.seen.length };
	assert.deepEqual(await dev.json("/durable-object?name=proxy"), { count: 1 });
	assert.deepEqual(await dev.json("/durable-object?name=proxy"), { count: 2 });
	assert.deepEqual(
		[...httpProxy.seen.slice(seenBefore.http), ...httpsProxy.seen.slice(seenBefore.https)],
		[],
		proxiesSaw(),
	);
	assert.ok(!sawHost(httpProxy, "/actors/names"), proxiesSaw());
});

test("fetch() picks the proxy or a direct connection for each redirect hop", { timeout: 60_000 }, async () => {
	let engine: string | undefined;
	for await (const path of glob("**/.open-orange/rivetkit/*/.rivetkit/var/engine/runtime.json", { cwd: project.directory })) {
		engine = (JSON.parse(await readFile(join(project.directory, path), "utf8")) as { endpoint: string }).endpoint;
	}
	assert.ok(engine !== undefined, "the Engine's runtime.json names its endpoint");

	// From a NO_PROXY host to a proxied host: the second hop goes through HTTP_PROXY.
	const proxied = `${proxiedHost}:${httpPort}`;
	const toProxied = `https://${directHost}:${httpsPort}/redirect?to=${encodeURIComponent(`http://${proxied}/`)}`;
	assert.deepEqual(await fetchFromWorker(toProxied), { body: `http ${proxied}` });
	assert.ok(httpProxy.seen.includes(`GET http://${proxied}/`), proxiesSaw());

	// From a proxied host to the Engine: the first hop goes through HTTP_PROXY, the second does not.
	// RivetKit's native startup requests to the Engine went through it before this test.
	const seenBefore = { http: httpProxy.seen.length, https: httpsProxy.seen.length };
	const toEngine = `http://${proxied}/redirect?to=${encodeURIComponent(new URL("/health", engine).href)}`;
	assert.equal(typeof (await fetchFromWorker(toEngine) as { body?: unknown }).body, "string", proxiesSaw());
	const seen = [...httpProxy.seen.slice(seenBefore.http), ...httpsProxy.seen.slice(seenBefore.https)];
	assert.deepEqual(seen, [`GET ${toEngine}`], proxiesSaw());
});

test("orange dev stops with an error that names a malformed proxy variable, without its value", { timeout: 60_000 }, async () => {
	const password = "orange-proxy-password";
	// A host that is not a URL host, and a `%` that is not percent-encoding, which undici's
	// ProxyAgent refuses with `URI malformed`.
	for (const value of [`http://user:${password}@[proxy.internal]:3128`, `http://user:${password}%zz@proxy.internal:3128`]) {
		const malformed = await copyProject(join(repositoryRoot, "tests", "fixtures", "outbound-proxy"));
		try {
			// NO_PROXY=* would send every request direct, so the Worker never needs the proxy.
			const startup = startOrangeDev(malformed.directory, "wrangler.jsonc", {
				environment: { HTTPS_PROXY: value, NO_PROXY: "*" },
			});
			const error = await startup.then(
				async (running) => {
					await running.close();
					assert.fail(`orange dev started with HTTPS_PROXY=${value}`);
				},
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			assert.match(error, /OpenOrange cannot use HTTPS_PROXY: it is not a proxy URL/);
			assert.ok(!error.includes(password), error);
		} finally {
			await malformed.dispose();
		}
	}
});
