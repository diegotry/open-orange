import { getEventListeners } from "node:events";

import { isCapnWebRpcTarget } from "../bindings/durable-objects/rpc/capnweb.js";
import { DurableObjectRpcTarget } from "../bindings/durable-objects/rpc/target.js";
import { Event, type EventInit } from "./event.js";
import {
	dispatchEventWithPolicy,
	getEventHandlerAttribute,
	beginHiddenEventTarget,
	endHiddenEventTarget,
	hideEventTargetState,
	setEventHandlerAttribute,
	setListenerAddedHook,
} from "./global-scope.js";
import { queueMicrotask, structuredClone } from "./native.js";
import { NodeEventTarget } from "./node-web.js";
import { uncloneablePlatformObjectError } from "./platform-clone.js";
import { illegalInvocationMessage, markAsRuntimeClass, setNameAndLength } from "./runtime-class.js";

// The init accepts MessagePort values from any declaration of the class, so
// its type is structural. The constructor checks the real brand at runtime.
export interface MessagePortLike {
	close(): void;
	postMessage(data?: unknown, options?: unknown): void;
	start(): void;
}

export interface MessageEventInit extends EventInit {
	data?: unknown;
	lastEventId?: string;
	origin?: string | null;
	ports?: readonly MessagePortLike[];
	source?: MessagePortLike | null;
}

interface MessageEventState {
	data: unknown;
	lastEventId: string;
	origin: string | null;
	ports: MessagePort[];
	source: MessagePort | null;
}

const messageEventStates = new WeakMap<object, MessageEventState>();

function messageEventState(event: object): MessageEventState {
	const state = messageEventStates.get(event);
	if (state === undefined) throw new TypeError("Illegal invocation");
	return state;
}

function messageEventPorts(ports: unknown): MessagePort[] {
	if (ports === undefined) return [];
	if (!Array.isArray(ports)) {
		throw new TypeError(
			"Incorrect type for the 'ports' field on 'Initializer': the provided value is not of type 'Array'.",
		);
	}
	return ports.map((port: unknown, index): MessagePort => {
		if (port instanceof MessagePort) return port;
		throw new TypeError(
			`Incorrect type for array element ${index}: the provided value is not of type 'MessagePort'.`,
		);
	});
}

function messageEventSource(source: unknown): MessagePort | null {
	if (source === undefined || source === null) return null;
	if (source instanceof MessagePort) return source;
	throw new TypeError(
		"Incorrect type for the 'source' field on 'Initializer': the provided value is not of type 'MessagePort'.",
	);
}

// workerd's MessageEvent takes its own MessagePort values in its init, unlike
// Node's, which only takes Node worker ports. Like workerd, ports must be an
// Array of MessagePort values and source must be a MessagePort or null.
// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/workerd/api/events.h#L176-L194
export class MessageEvent extends Event {
	constructor(type: string, init: MessageEventInit = {}) {
		super(type, init);
		messageEventStates.set(this, {
			data: init.data ?? null,
			lastEventId: init.lastEventId === undefined ? "" : String(init.lastEventId),
			origin: init.origin === undefined ? "" : init.origin,
			ports: messageEventPorts(init.ports),
			source: messageEventSource(init.source),
		});
	}

	get data(): unknown {
		return messageEventState(this).data;
	}

	get lastEventId(): string {
		return messageEventState(this).lastEventId;
	}

	get origin(): string | null {
		return messageEventState(this).origin;
	}

	get ports(): MessagePort[] {
		return messageEventState(this).ports;
	}

	get source(): MessagePort | null {
		return messageEventState(this).source;
	}
}

function trustedMessageEvent(type: string, data: unknown, source: MessagePort): MessageEvent {
	const event = new MessageEvent(type, { data, origin: null, source });
	Object.defineProperty(event, "isTrusted", { configurable: true, enumerable: true, value: true });
	return event;
}

function trustedEvent(type: string): Event {
	const event = new Event(type);
	Object.defineProperty(event, "isTrusted", { configurable: true, enumerable: true, value: true });
	return event;
}

const badOptionsMessage =
	"Failed to execute 'postMessage' on 'MessagePort': parameter 2 is not of type 'Array or PostMessageOptions'.";
const badTransferMessage =
	"Incorrect type for the 'transfer' field on 'PostMessageOptions': the provided value is not of type 'Array'.";

// The length of a transfer list, read as JSG converts a sequence<any>: every
// element is read, so a getter on one runs.
function transferListLength(list: readonly unknown[]): number {
	const length = list.length;
	for (let index = 0; index < length; index++) void list[index];
	return length;
}

// Converts postMessage()'s `(sequence<any> or PostMessageOptions)` options as
// JSG converts the union, and reports whether they name anything to transfer.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/per_isolate/messagechannel/messagechannel.ts#L125-L150
function hasTransfer(options: unknown): boolean {
	if (options === undefined || options === null) return false;
	if (Array.isArray(options)) return transferListLength(options) > 0;
	if (typeof options !== "object" && typeof options !== "function") {
		throw new TypeError(badOptionsMessage);
	}
	const transfer: unknown = Reflect.get(options, "transfer");
	if (transfer === undefined) return false;
	if (!Array.isArray(transfer)) throw new TypeError(badTransferMessage);
	return transferListLength(transfer) > 0;
}

type PortState = "closed" | "pending" | "started";

// Only MessageChannel constructs and entangles ports.
const entangleToken = Symbol("MessagePort");
let entangle: (port1: MessagePort, port2: MessagePort) => void;
let requirePort: (receiver: unknown) => void;

// An in-process MessagePort, like workerd's: delivery is deferred to a
// microtask, messages queue until the port has a message listener, and a
// throwing listener also produces a "messageerror" event. Every member is
// brand-checked, and the class has JSG's shape.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/per_isolate/messagechannel/messagechannel.ts#L169-L335
export class MessagePort extends NodeEventTarget {
	#other: MessagePort | undefined;
	#queue: unknown[] = [];
	#state: PortState = "pending";

	static {
		entangle = (port1, port2): void => {
			port1.#other = port2;
			port2.#other = port1;
		};
		requirePort = (receiver): void => {
			if (typeof receiver !== "object" || receiver === null || !(#state in receiver)) {
				throw new TypeError(illegalInvocationMessage);
			}
		};
	}

	constructor(token?: typeof entangleToken) {
		if (token !== entangleToken) throw new TypeError("Illegal constructor");
		beginHiddenEventTarget();
		super();
		endHiddenEventTarget();
		setListenerAddedHook(this, (type) => {
			if (type === "message") this.#start();
		});
	}

	postMessage(data?: unknown, options?: unknown[] | { transfer?: unknown[] }): void {
		requirePort(this);
		if (hasTransfer(options)) throw new Error("Transfer list is not supported");
		if (
			typeof data === "object" &&
			data !== null &&
			(data instanceof DurableObjectRpcTarget || isCapnWebRpcTarget(data))
		) {
			throw new DOMException(
				"Could not serialize object of type \"RpcTarget\". This type does not support serialization.",
				"DataCloneError",
			);
		}
		// Serialized first, even with no live peer: a value that cannot be
		// cloned throws whether or not anything would receive it.
		const platformError = uncloneablePlatformObjectError(data);
		if (platformError !== undefined) throw platformError;
		const cloned = structuredClone(data);
		const other = this.#other;
		if (other !== undefined) other.#deliver(cloned);
	}

	close(): void {
		requirePort(this);
		this.#close();
	}

	start(): void {
		requirePort(this);
		this.#start();
	}

	get onmessage(): unknown {
		requirePort(this);
		return getEventHandlerAttribute(this, "message");
	}

	// The handler keeps the position of its first assignment. Clearing it
	// removes that position, and a non-callable object still starts the port.
	set onmessage(handler: unknown) {
		requirePort(this);
		setEventHandlerAttribute(this, "message", handler);
	}

	// The peer's 'close' fires first, and a throwing 'close' listener's
	// exception escapes close() under every dispatch policy.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/per_isolate/messagechannel/messagechannel.ts#L247-L255
	#close(): void {
		if (this.#state === "closed") return;
		this.#state = "closed";
		this.#queue = [];
		const other = this.#other;
		this.#other = undefined;
		if (other !== undefined) other.#close();
		dispatchEventWithPolicy(this, trustedEvent("close"), "propagate");
	}

	#hasMessageListeners(): boolean {
		return getEventListeners(this, "message").length > 0;
	}

	#deliver(data: unknown): void {
		if (this.#state === "closed") return;
		if (this.#state === "started" && !this.#hasMessageListeners()) this.#state = "pending";
		if (this.#state === "pending") {
			// Not push(): delivery calls nothing user code can patch.
			const queue = this.#queue;
			queue[queue.length] = data;
			return;
		}
		queueMicrotask(() => this.#dispatchMessage(data));
	}

	#start(): void {
		if (this.#state !== "pending") return;
		this.#state = "started";
		const queued = this.#queue;
		this.#queue = [];
		if (queued.length === 0) return;
		queueMicrotask(() => {
			for (let index = 0; index < queued.length; index++) this.#dispatchMessage(queued[index]);
		});
	}

	#dispatchMessage(data: unknown): void {
		if (this.#state === "closed") return;
		const errors = dispatchEventWithPolicy(
			this,
			trustedMessageEvent("message", data, this),
			"report",
		);
		if (errors.threw) {
			dispatchEventWithPolicy(
				this,
				trustedMessageEvent("messageerror", errors.error, this),
				"report",
			);
		}
	}
}

export class MessageChannel {
	declare readonly port1: MessagePort;
	declare readonly port2: MessagePort;

	constructor() {
		const port1 = new MessagePort(entangleToken);
		const port2 = new MessagePort(entangleToken);
		entangle(port1, port2);
		// As JSG's lazy instance properties are, including their order.
		Object.defineProperties(this, {
			port2: { configurable: true, enumerable: true, value: port2, writable: false },
			port1: { configurable: true, enumerable: true, value: port1, writable: false },
		});
	}
}

// The rest gives the classes JSG's shape: enumerable members, anonymous
// accessor functions of length 0, lengths that count no optional arguments,
// and the runtime-class marks.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/per_isolate/messagechannel/messagechannel.ts#L370-L416
setNameAndLength(MessagePort.prototype.postMessage, "postMessage", 0);
Object.defineProperties(MessagePort.prototype, {
	close: { enumerable: true },
	postMessage: { enumerable: true },
	start: { enumerable: true },
});
const onmessage = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage");
setNameAndLength(onmessage?.get, "", 0);
setNameAndLength(onmessage?.set, "", 0);
Object.defineProperty(MessagePort.prototype, "onmessage", { enumerable: true });
setNameAndLength(MessagePort, "MessagePort", 0);
markAsRuntimeClass(MessagePort.prototype, "MessagePort");
markAsRuntimeClass(MessageChannel.prototype, "MessageChannel");
hideEventTargetState(MessagePort.prototype);
