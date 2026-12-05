import { DOMException } from "./native.js";

// workerd turns a JavaScript error that crosses into its C++ stream machinery
// into a kj::Exception and back. With enhanced_error_serialization the result
// keeps an Error's type and message but is a new object, and any other value
// becomes an Error whose message is the value.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/streams/compression/propagation.js#L54-L116
export function recreateThroughKj(reason: unknown): unknown {
	if (reason instanceof DOMException) return new DOMException(reason.message, reason.name);
	if (reason instanceof Error) {
		const constructor: unknown = reason.constructor;
		if (typeof constructor === "function") {
			try {
				const copy: unknown = Reflect.construct(constructor, [reason.message]);
				if (copy instanceof Error) return copy;
			} catch {
				// A subclass whose constructor needs other arguments.
			}
		}
		return new Error(reason.message);
	}
	return new Error(String(reason));
}
