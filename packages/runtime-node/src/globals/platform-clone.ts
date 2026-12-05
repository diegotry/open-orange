import { isArrayBuffer, isArrayBufferView, isProxy, isSharedArrayBuffer } from "node:util/types";

import { DOMException } from "./dom-exception.js";
import { uncloneableUrlTypeName } from "./url.js";
import { URLPattern } from "./url-pattern.js";

const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectKeys = Object.keys;

// The workerd type name of a value its serializer refuses, among the classes
// Orange implements over Node.js classes that Node.js's serializer either
// refuses with a generic message (URL, URLPattern) or copies as an empty
// object (URLSearchParams and its iterators).
function uncloneableTypeName(value: object): string | undefined {
	const urlType = uncloneableUrlTypeName(value);
	if (urlType !== undefined) return urlType;
	if (value instanceof URLPattern) {
		const constructor: unknown = Reflect.get(value, "constructor");
		return typeof constructor === "function" && constructor.name !== ""
			? constructor.name
			: "URLPattern";
	}
	return undefined;
}

// workerd's serializer refuses a URL, URLPattern, or URLSearchParams anywhere
// in a value, naming its class. This walks the value in the serializer's
// order (own enumerable data properties, then Map and Set entries) and
// returns that DataCloneError for the first one. It stops at a value that
// Node.js refuses on its own, such as a function, so that Node.js reports it,
// and it does not run getters.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/jsg/ser.c%2B%2B#L301-L310
export function uncloneablePlatformObjectError(value: unknown): DOMException | undefined {
	const seen = new Set<object>();
	const pending: unknown[] = [value];
	while (pending.length > 0) {
		const current = pending.pop();
		if (typeof current === "function" || typeof current === "symbol") return undefined;
		if (typeof current !== "object" || current === null || seen.has(current)) continue;
		seen.add(current);
		if (isProxy(current)) return undefined;
		const name = uncloneableTypeName(current);
		if (name !== undefined) {
			return new DOMException(
				`Could not serialize object of type "${name}". This type does not support serialization.`,
				"DataCloneError",
			);
		}
		if (
			isArrayBuffer(current) ||
			isSharedArrayBuffer(current) ||
			isArrayBufferView(current) ||
			current instanceof Date ||
			current instanceof RegExp ||
			current instanceof Error
		) {
			continue;
		}
		const children: unknown[] = [];
		if (current instanceof Map) {
			for (const [key, entry] of current) children.push(key, entry);
		} else if (current instanceof Set) {
			for (const entry of current) children.push(entry);
		} else {
			for (const key of objectKeys(current)) {
				const descriptor = getOwnPropertyDescriptor(current, key);
				if (descriptor !== undefined && "value" in descriptor) children.push(descriptor.value);
			}
		}
		// Depth first, in property order.
		for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
	}
	return undefined;
}
