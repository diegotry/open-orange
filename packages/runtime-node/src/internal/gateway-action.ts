import { Buffer } from "node:buffer";
import { createRequire } from "node:module";

// Sends one action whose only argument is bytes to the Engine gateway, as the pinned RivetKit
// client sends it with the `bare` encoding, and decodes the answer as that client decodes it.
// RivetKit's client builds a Request with the global Request, reads its body back through a
// stream, and copies its headers, before it calls the gateway. In Orange those globals are the
// Workers' own, so each call paid for that twice. Here the call is one undici request.
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit/src/client/actor-handle.ts#L404-L442
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit/src/client/utils.ts#L150-L290

const requireFromRivetKit = createRequire(createRequire(import.meta.url).resolve("rivetkit"));
// The CBOR codec that RivetKit encodes and decodes action payloads with.
const cbor = requireFromRivetKit("cbor-x") as { decode(bytes: Uint8Array): unknown };

// RivetKit's client protocol version, which the pinned client sends. The Engine and RivetKit
// answer an action in the version that the request carries.
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit/src/common/client-protocol-versioned.ts
const clientProtocolVersion = 4;

/** A Rivet error that the gateway or the actor answered instead of the action's result. */
export class GatewayActionError extends Error {
	override name = "RivetError";
	constructor(
		readonly group: string,
		readonly code: string,
		message: string,
		readonly statusCode: number,
		readonly metadata: unknown,
	) {
		super(message);
	}
}

function writeUvarint(out: number[], value: number): void {
	let rest = value;
	while (rest >= 0x80) {
		out.push((rest % 0x80) | 0x80);
		rest = Math.floor(rest / 0x80);
	}
	out.push(rest);
}

function readUvarint(bytes: Uint8Array, offset: number): { next: number; value: number } {
	let value = 0;
	for (let shift = 0, index = offset; index < bytes.byteLength; shift += 7, index += 1) {
		const byte = bytes[index]!;
		value += (byte & 0x7f) * 2 ** shift;
		if ((byte & 0x80) === 0) return { next: index + 1, value };
	}
	throw new Error("Rivet gateway answer ended inside a length");
}

/**
 * The BARE `HttpActionRequest` with its 2-byte version: `args` is the CBOR array `[bytes]`. The
 * actor decodes a CBOR byte string as a Uint8Array, as it decodes RivetKit's base64 form of one.
 */
export function encodeGatewayActionRequest(bytes: Uint8Array): Uint8Array {
	const cborHead: number[] = [0x81];
	const length = bytes.byteLength;
	if (length < 24) cborHead.push(0x40 | length);
	else if (length < 0x100) cborHead.push(0x58, length);
	else if (length < 0x10000) cborHead.push(0x59, length >>> 8, length & 0xff);
	else cborHead.push(0x5a, length >>> 24, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff);
	const head: number[] = [clientProtocolVersion & 0xff, clientProtocolVersion >>> 8];
	writeUvarint(head, cborHead.length + length);
	head.push(...cborHead);
	const out = new Uint8Array(head.length + length);
	out.set(head, 0);
	out.set(bytes, head.length);
	return out;
}

// RivetKit's JSON-compatible CBOR values, as its client revives them.
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit/src/common/encoding.ts#L303-L305
function revive(value: unknown, seen: WeakMap<object, unknown>): unknown {
	if (typeof value !== "object" || value === null) return value;
	const known = seen.get(value);
	if (known !== undefined) return known;
	if (value instanceof Map) {
		const map = new Map<unknown, unknown>();
		seen.set(value, map);
		for (const [key, entry] of value) map.set(revive(key, seen), revive(entry, seen));
		return map;
	}
	if (Array.isArray(value)) {
		if (value.length === 2 && typeof value[0] === "string" && value[0].startsWith("$")) {
			const [tag, payload] = value as [string, unknown];
			switch (tag) {
				case "$BigInt":
					return BigInt(payload as string);
				case "$ArrayBuffer":
					return new Uint8Array(Buffer.from(payload as string, "base64")).buffer;
				case "$Uint8Array":
					return new Uint8Array(Buffer.from(payload as string, "base64"));
				case "$Undefined":
					return undefined;
				case "$Set": {
					const set = new Set<unknown>();
					seen.set(value, set);
					for (const entry of payload as unknown[]) set.add(revive(entry, seen));
					return set;
				}
			}
			if (tag.startsWith("$$")) {
				const escaped: unknown[] = [tag.slice(1)];
				seen.set(value, escaped);
				escaped.push(revive(payload, seen));
				return escaped;
			}
			throw new Error(`Unknown JSON encoding type: ${tag}`);
		}
		const array: unknown[] = [];
		seen.set(value, array);
		for (const entry of value) array.push(revive(entry, seen));
		return array;
	}
	const prototype: unknown = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return value;
	const object: Record<string, unknown> = {};
	seen.set(value, object);
	for (const [key, entry] of Object.entries(value)) object[key] = revive(entry, seen);
	return object;
}

function decodeCborCompat(bytes: Uint8Array): unknown {
	return revive(cbor.decode(bytes), new WeakMap());
}

/** The `output` of a BARE `HttpActionResponse` that follows its 2-byte version. */
export function decodeGatewayActionResponse(body: Uint8Array): unknown {
	const { next, value: length } = readUvarint(body, 2);
	if (next + length > body.byteLength) throw new Error("Rivet gateway answer is shorter than its output");
	return decodeCborCompat(body.subarray(next, next + length));
}

function readBareString(body: Uint8Array, offset: number): { next: number; value: string } {
	const { next, value: length } = readUvarint(body, offset);
	if (next + length > body.byteLength) throw new Error("Rivet error is shorter than its text");
	return { next: next + length, value: Buffer.from(body.buffer, body.byteOffset + next, length).toString("utf8") };
}

/**
 * The error of a failed action. The gateway answers its own errors in JSON, and the actor answers
 * a BARE `HttpResponseError` for a `bare` request. RivetKit's client throws the same group, code,
 * message and status, and reports a waiting actor that was destroyed as not found.
 * https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/engine/packages/guard-core/src/errors.rs#L84-L114
 * https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-rust/packages/rivetkit-core/src/registry/http.rs#L866-L918
 */
export function decodeGatewayActionError(
	status: number,
	statusText: string,
	contentType: string | undefined,
	body: Uint8Array,
): Error {
	let group: string;
	let code: string;
	let message: string;
	let metadata: unknown;
	try {
		if (contentType?.includes("application/json") === true) {
			const parsed: unknown = JSON.parse(Buffer.from(body).toString("utf8"));
			if (typeof parsed !== "object" || parsed === null) throw new Error("not an object");
			const fields = parsed as Record<string, unknown>;
			if (typeof fields.group !== "string" || typeof fields.code !== "string") throw new Error("no code");
			group = fields.group;
			code = fields.code;
			message = typeof fields.message === "string" ? fields.message : `${group}.${code}`;
			metadata = fields.metadata;
		} else {
			const groupField = readBareString(body, 2);
			const codeField = readBareString(body, groupField.next);
			const messageField = readBareString(body, codeField.next);
			group = groupField.value;
			code = codeField.value;
			message = messageField.value;
			if (body[messageField.next] === 1) {
				const { next, value: length } = readUvarint(body, messageField.next + 1);
				metadata = decodeCborCompat(body.subarray(next, next + length));
			}
		}
	} catch {
		return new Error(`${statusText} (${status}):\n${Buffer.from(body).toString("utf8")}`);
	}
	if (group === "actor" && code === "destroyed_while_waiting_for_ready") {
		return new GatewayActionError("actor", "not_found", "The actor does not exist or was destroyed.", 404, metadata);
	}
	return new GatewayActionError(group, code, message, status, metadata);
}
