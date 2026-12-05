export interface DOMExceptionConstructor {
	readonly prototype: DOMException;
	new (message?: string, name?: string): DOMException;
	readonly ABORT_ERR: 20;
	readonly DATA_CLONE_ERR: 25;
	readonly DOMSTRING_SIZE_ERR: 2;
	readonly HIERARCHY_REQUEST_ERR: 3;
	readonly INDEX_SIZE_ERR: 1;
	readonly INUSE_ATTRIBUTE_ERR: 10;
	readonly INVALID_ACCESS_ERR: 15;
	readonly INVALID_CHARACTER_ERR: 5;
	readonly INVALID_MODIFICATION_ERR: 13;
	readonly INVALID_NODE_TYPE_ERR: 24;
	readonly INVALID_STATE_ERR: 11;
	readonly NAMESPACE_ERR: 14;
	readonly NETWORK_ERR: 19;
	readonly NO_DATA_ALLOWED_ERR: 6;
	readonly NO_MODIFICATION_ALLOWED_ERR: 7;
	readonly NOT_FOUND_ERR: 8;
	readonly NOT_SUPPORTED_ERR: 9;
	readonly QUOTA_EXCEEDED_ERR: 22;
	readonly SECURITY_ERR: 18;
	readonly SYNTAX_ERR: 12;
	readonly TIMEOUT_ERR: 23;
	readonly TYPE_MISMATCH_ERR: 17;
	readonly URL_MISMATCH_ERR: 21;
	readonly VALIDATION_ERR: 16;
	readonly WRONG_DOCUMENT_ERR: 4;
}

function isDOMExceptionConstructor(value: unknown): value is DOMExceptionConstructor {
	return typeof value === "function" && typeof Reflect.get(value, "prototype") === "object";
}

const maybeNodeDOMException: unknown = globalThis.DOMException;
if (!isDOMExceptionConstructor(maybeNodeDOMException)) {
	throw new Error("Node.js does not provide the required DOMException global");
}
const NodeDOMException = maybeNodeDOMException;
const nodePrototype: object = NodeDOMException.prototype;
const captureStackTrace = Error.captureStackTrace;

// WebIDL's DOMString conversion. A template literal throws a TypeError for a
// symbol, as WebIDL does.
function toDOMString(value: unknown): string {
	return `${value}`;
}

// workerd's DOMException follows WebIDL: the second argument is always a
// name, never Node's options bag, both arguments convert to strings with the
// message first, and the stack starts at the code that constructed it.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/dom-exception/AGENTS.md#L33-L43
//
// It wraps Node's DOMException and shares its prototype, so DOMExceptions
// that Node creates (abort reasons, DataCloneError) stay instances of the
// global and Node keeps cloning them.
function WorkersDOMException(...args: unknown[]): object {
	if (new.target === undefined) {
		throw new TypeError("Class constructor DOMException cannot be invoked without 'new'");
	}
	const message = args[0] === undefined ? "" : toDOMString(args[0]);
	const name = args[1] === undefined ? "Error" : toDOMString(args[1]);
	const error: object = Reflect.construct(NodeDOMException, [message, name], new.target);
	// Node captures the stack inside its constructor. V8's DOMException, as
	// for subclasses of Error, starts it below the outermost constructor.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/dom-exception/AGENTS.md#L73
	captureStackTrace(error, new.target);
	return error;
}
Object.defineProperty(WorkersDOMException, "name", { value: "DOMException" });
// The legacy code constants: enumerable, read-only and not configurable.
for (const key of Reflect.ownKeys(NodeDOMException)) {
	if (typeof key !== "string" || !key.endsWith("_ERR")) continue;
	const descriptor = Reflect.getOwnPropertyDescriptor(NodeDOMException, key);
	if (descriptor !== undefined) Object.defineProperty(WorkersDOMException, key, descriptor);
}
Object.defineProperty(WorkersDOMException, "prototype", { value: nodePrototype, writable: false });
Object.defineProperty(nodePrototype, "constructor", {
	configurable: true,
	enumerable: false,
	value: WorkersDOMException,
	writable: true,
});

const maybeDOMException: unknown = WorkersDOMException;
if (!isDOMExceptionConstructor(maybeDOMException)) {
	throw new Error("OpenOrange could not wrap the DOMException global");
}
export const DOMException = maybeDOMException;
