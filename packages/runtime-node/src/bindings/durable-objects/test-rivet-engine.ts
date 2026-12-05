import { Buffer } from "node:buffer";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";

// A local HTTP server that answers as the Rivet Engine and its gateway, for tests of Orange's real
// RivetKit client (createRivetActorClient). It hosts one actor, and `answer` gets each of its
// actions. The action wire format is RivetKit 3.1.2-rc.12's `bare` encoding: a 2-byte version, then a
// BARE `data` that holds RivetKit's JSON-compatible CBOR, which carries a Uint8Array in base64.
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit/src/client/actor-handle.ts#L404-L442

const requireFromRivetKit = createRequire(createRequire(import.meta.url).resolve("rivetkit"));
const cbor = requireFromRivetKit("cbor-x") as {
	decode(bytes: Uint8Array): unknown;
	encode(value: unknown): Uint8Array;
};
const compatUint8Array = "$Uint8Array";

/** A Rivet error that the gateway or the actor answers instead of an action's result. */
export interface FakeRivetError {
	readonly code: string;
	readonly group: string;
	readonly status: number;
}

export interface FakeRivetEngine {
	/** The `endpoint` for createRivetActorClient. */
	readonly endpoint: string;
	/** Action requests that reached the gateway. */
	readonly actionRequests: number;
	/** Raw requests, such as a Cap'n Web batch, that reached the gateway. */
	readonly rawRequests: number;
	close(): Promise<void>;
}

function toCompat(value: unknown): unknown {
	if (value instanceof Uint8Array) return [compatUint8Array, Buffer.from(value).toString("base64")];
	if (Array.isArray(value)) return value.map(toCompat);
	return value;
}

function fromCompat(value: unknown): unknown {
	if (!Array.isArray(value)) return value;
	if (value.length === 2 && value[0] === compatUint8Array && typeof value[1] === "string") {
		return new Uint8Array(Buffer.from(value[1], "base64"));
	}
	return value.map(fromCompat);
}

function readUvarint(bytes: Uint8Array, offset: number): { value: number; next: number } {
	let value = 0;
	for (let shift = 0, index = offset; ; shift += 7, index += 1) {
		const byte = bytes[index]!;
		value += (byte & 0x7f) * 2 ** shift;
		if ((byte & 0x80) === 0) return { next: index + 1, value };
	}
}

function writeUvarint(value: number): number[] {
	const out: number[] = [];
	for (let rest = value; ; rest = Math.floor(rest / 128)) {
		if (rest < 128) return [...out, rest];
		out.push((rest % 128) | 0x80);
	}
}

async function readBody(request: IncomingMessage): Promise<Uint8Array> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	return new Uint8Array(Buffer.concat(chunks));
}

export async function startFakeRivetEngine(
	answer: (name: string, args: unknown[]) => Promise<unknown | FakeRivetError>,
	answerRaw: (request: Request) => Promise<Response> = async () =>
		Response.json({ code: "not_found", group: "fixture", message: "no raw route" }, { status: 404 }),
): Promise<FakeRivetEngine> {
	let actionRequests = 0;
	let rawRequests = 0;
	const server = createServer((request, response) => {
		void (async () => {
			const body = await readBody(request);
			const path = new URL(request.url ?? "/", "http://engine").pathname;
			response.setHeader("content-type", "application/json");
			if (request.method === "PUT" && path === "/actors") {
				const { key, name } = JSON.parse(Buffer.from(body).toString()) as { key: string; name: string };
				response.end(JSON.stringify({
					actor: { actor_id: "fixture-actor", create_ts: 0, key, name, namespace_id: "fixture", pool: "default" },
					created: false,
				}));
				return;
			}
			if (request.method === "POST" && path === "/auth/tokens") {
				response.end(JSON.stringify({ expires_ts: Date.now() + 3_600_000, issued_ts: Date.now(), token: "fixture-token" }));
				return;
			}
			const raw = /^\/gateway\/fixture-actor\/request(\/.*)$/.exec(path);
			if (raw !== null) {
				rawRequests += 1;
				const forwarded = new Request(`http://actor${raw[1]}`, {
					...(body.byteLength === 0 ? {} : { body }),
					// The actor's own headers; the hop's framing headers stay on this hop.
					headers: Object.entries(request.headers).flatMap(([name, value]) =>
						typeof value === "string" && (name === "content-type" || name.startsWith("x-"))
							? [[name, value] as [string, string]]
							: [],
					),
					method: request.method ?? "GET",
				});
				const result = await answerRaw(forwarded);
				response.statusCode = result.status;
				result.headers.forEach((value, name) => response.setHeader(name, value));
				response.end(Buffer.from(await result.arrayBuffer()));
				return;
			}
			const action = /^\/gateway\/fixture-actor\/action\/([^/]+)$/.exec(path);
			if (request.method !== "POST" || action === null) {
				response.statusCode = 404;
				response.end(JSON.stringify({ code: "not_found", group: "fixture", message: path }));
				return;
			}
			actionRequests += 1;
			const version = body.subarray(0, 2);
			const { next, value: length } = readUvarint(body, 2);
			const args = fromCompat(cbor.decode(body.subarray(next, next + length))) as unknown[];
			const result = await answer(decodeURIComponent(action[1]!), args);
			if (typeof result === "object" && result !== null && "status" in result && "group" in result) {
				const error = result as FakeRivetError;
				response.statusCode = error.status;
				response.end(JSON.stringify({ code: error.code, group: error.group, message: `${error.group}.${error.code}` }));
				return;
			}
			const output = cbor.encode(toCompat(result));
			response.setHeader("content-type", "application/octet-stream");
			response.end(Buffer.concat([version, Buffer.from(writeUvarint(output.byteLength)), output]));
		})().catch((error: unknown) => {
			response.statusCode = 500;
			response.end(JSON.stringify({ code: "fixture_failed", group: "fixture", message: String(error) }));
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (address === null || typeof address !== "object") throw new Error("The fake Rivet Engine has no port");
	return {
		get actionRequests() {
			return actionRequests;
		},
		get rawRequests() {
			return rawRequests;
		},
		async close(): Promise<void> {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
		endpoint: `http://127.0.0.1:${address.port}`,
	};
}
