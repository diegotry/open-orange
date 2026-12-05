import * as nodeStream from "node:stream";
import { URL as NodeURL } from "node:url";
import { TextDecoder as NodeTextDecoder, TextEncoder as NodeTextEncoder } from "node:util";

import { currentExecutionContext } from "../context.js";
import { currentDurableObjectOutputGate } from "../internal/output-gate.js";
import { Event } from "./event.js";
import {
	dispatchEventWithPolicy,
	ErrorEvent,
	getEventHandlerAttribute,
	beginHiddenEventTarget,
	endHiddenEventTarget,
	hideEventTargetState,
	setEventHandlerAttribute,
} from "./global-scope.js";
import { fetch, Headers, Response } from "./http.js";
import { MessageEvent } from "./messagechannel.js";
import { AbortController, ReadableStream } from "./native.js";
import { NodeEventTarget } from "./node-web.js";
import { illegalInvocationMessage, markAsRuntimeClass, setNameAndLength } from "./runtime-class.js";

interface Fetcher {
	fetch(input: string, init: object): Promise<InstanceType<typeof globalThis.Response>>;
}

export interface EventSourceInit {
	fetcher?: Fetcher;
	withCredentials?: boolean;
}

type Reader = ReadableStreamDefaultReader<unknown>;

// The built-ins an EventSource reaches after user code runs, captured first so
// that patching them does not change how it parses or delivers events.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/per_isolate/eventsource/eventsource.ts#L112-L153
const promiseThen = Promise.prototype.then;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringIndexOf = String.prototype.indexOf;
const stringSlice = String.prototype.slice;
const textDecoderDecode = NodeTextDecoder.prototype.decode;
const textEncoderEncode = NodeTextEncoder.prototype.encode;
const readableStreamGetReader = ReadableStream.prototype.getReader;
const readerRead = ReadableStreamDefaultReader.prototype.read;
const readerCancel = ReadableStreamDefaultReader.prototype.cancel;
const abortControllerAbort = AbortController.prototype.abort;
const abortControllerSignal = Object.getOwnPropertyDescriptor(
	AbortController.prototype,
	"signal",
)?.get;
const readableStreamLocked = Object.getOwnPropertyDescriptor(
	ReadableStream.prototype,
	"locked",
)?.get;

function responseGetter(name: string): Function {
	const getter = Object.getOwnPropertyDescriptor(Response.prototype, name)?.get;
	if (getter === undefined) throw new Error(`OpenOrange Response does not define ${name}`);
	return getter;
}
const responseOk = responseGetter("ok");
const responseStatus = responseGetter("status");
const responseHeaders = responseGetter("headers");
const responseRedirected = responseGetter("redirected");
const responseUrl = responseGetter("url");
const responseBody = responseGetter("body");
const headersGet = Headers.prototype.get;

function call<Result>(fn: Function | undefined, receiver: unknown, ...args: unknown[]): Result {
	if (fn === undefined) throw new TypeError("OpenOrange could not capture a built-in");
	return Reflect.apply(fn, receiver, args);
}

function then<Value>(
	promise: Promise<Value>,
	onFulfilled: (value: Value) => void,
	onRejected: (error: unknown) => void,
): void {
	call(promiseThen, promise, onFulfilled, onRejected);
}

const noRequestMessage =
	"An EventSource can only be created within the context of a worker request.";
const notBytesMessage = "Draining read encountered a value that cannot be converted to bytes";

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;
type ReadyState = typeof CONNECTING | typeof OPEN | typeof CLOSED;

// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/per_isolate/eventsource/eventsource.ts#L168-L170
const DEFAULT_RECONNECTION_TIME = 2_000;
const MIN_RECONNECTION_TIME = 1_000;
const MAX_RECONNECTION_TIME = 10_000;

const LF = 0x0a;
const COLON = 0x3a;
const SPACE = 0x20;
const DIGIT_0 = 0x30;
const DIGIT_9 = 0x39;

// EventSource.from() passes this token to build an instance without a URL.
const fromStream = Symbol("EventSource.from");

interface Message {
	readonly data: string;
	readonly lastEventId: string;
	readonly type: string;
}

// A Worker request or a Durable Object event has an IoContext in workerd. Only module scope does
// not.
function hasRequestContext(): boolean {
	return (
		currentExecutionContext() !== undefined || currentDurableObjectOutputGate() !== undefined
	);
}

function requireRequestContext(): void {
	if (!hasRequestContext()) throw new DOMException(noRequestMessage, "NotSupportedError");
}

// workerd accepts only its Fetcher type. Orange accepts any object with a
// fetch() method, which covers service bindings and Durable Object stubs.
function isFetcher(value: unknown): value is Fetcher {
	return (
		((typeof value === "object" && value !== null) || typeof value === "function") &&
		typeof Reflect.get(value, "fetch") === "function"
	);
}

function isEventStream(contentType: string): boolean {
	const essence = contentType.split(";", 1)[0]?.trim().toLowerCase();
	return essence === "text/event-stream";
}

function isAsciiDigits(value: string): boolean {
	if (value.length === 0) return false;
	for (let index = 0; index < value.length; index++) {
		const code: number = call(stringCharCodeAt, value, index);
		if (code < DIGIT_0 || code > DIGIT_9) return false;
	}
	return true;
}

// The HTML standard's event stream interpretation, over decoded text: lines,
// fields, and the dispatch of each event they complete.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/per_isolate/eventsource/eventsource.ts#L207-L329
class EventStreamParser {
	// The text of the line in progress, and whether the last text ended in a
	// CR, so that an LF beginning the next is part of the same line ending.
	#partial = "";
	#afterCR = false;
	#data = "";
	#eventType = "";
	#lastEventIdBuffer: string;
	lastEventId: string;
	retry: number | undefined = undefined;

	constructor(lastEventId: string) {
		this.#lastEventIdBuffer = lastEventId;
		this.lastEventId = lastEventId;
	}

	feed(text: string, messages: Message[]): void {
		let start = 0;
		if (this.#afterCR) {
			this.#afterCR = false;
			if (text.length > 0 && call<number>(stringCharCodeAt, text, 0) === LF) start = 1;
		}
		let lf: number = call(stringIndexOf, text, "\n", start);
		let cr: number = call(stringIndexOf, text, "\r", start);
		while (start < text.length) {
			if (lf !== -1 && lf < start) lf = call(stringIndexOf, text, "\n", start);
			if (cr !== -1 && cr < start) cr = call(stringIndexOf, text, "\r", start);
			let end: number;
			if (cr === -1) end = lf;
			else if (lf === -1) end = cr;
			else end = cr < lf ? cr : lf;
			if (end === -1) break;
			const line = this.#partial + call<string>(stringSlice, text, start, end);
			this.#partial = "";
			this.#processLine(line, messages);
			start = end + 1;
			if (end === cr) {
				if (start === text.length) this.#afterCR = true;
				else if (call<number>(stringCharCodeAt, text, start) === LF) start++;
			}
		}
		if (start < text.length) this.#partial += call<string>(stringSlice, text, start);
	}

	#processLine(line: string, messages: Message[]): void {
		if (line.length === 0) {
			this.#dispatch(messages);
			return;
		}
		if (call<number>(stringCharCodeAt, line, 0) === COLON) return;
		const colon: number = call(stringIndexOf, line, ":");
		let field: string;
		let value: string;
		if (colon === -1) {
			field = line;
			value = "";
		} else {
			field = call(stringSlice, line, 0, colon);
			const valueStart =
				colon + 1 < line.length && call<number>(stringCharCodeAt, line, colon + 1) === SPACE
					? colon + 2
					: colon + 1;
			value = call(stringSlice, line, valueStart);
		}
		switch (field) {
			case "event":
				this.#eventType = value;
				break;
			case "data":
				this.#data += `${value}\n`;
				break;
			case "id":
				if (call<number>(stringIndexOf, value, "\0") === -1) this.#lastEventIdBuffer = value;
				break;
			case "retry":
				if (isAsciiDigits(value)) {
					this.retry = Math.min(
						Math.max(Number(value), MIN_RECONNECTION_TIME),
						MAX_RECONNECTION_TIME,
					);
				}
				break;
		}
	}

	#dispatch(messages: Message[]): void {
		this.lastEventId = this.#lastEventIdBuffer;
		if (this.#data.length === 0) {
			this.#eventType = "";
			return;
		}
		const data: string = call(stringSlice, this.#data, 0, this.#data.length - 1);
		const type = this.#eventType.length === 0 ? "message" : this.#eventType;
		this.#data = "";
		this.#eventType = "";
		messages[messages.length] = { data, lastEventId: this.lastEventId, type };
	}
}

const encoder = new NodeTextEncoder();

// A chunk as bytes, as workerd's draining read converts it: a string as its
// UTF-8, any buffer or view as its bytes. Undefined for anything else.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/per_isolate/eventsource/eventsource.ts#L333-L353
function chunkBytes(chunk: unknown): Uint8Array | undefined {
	if (typeof chunk === "string") return call(textEncoderEncode, encoder, chunk);
	if (chunk instanceof ArrayBuffer || chunk instanceof SharedArrayBuffer) {
		return new Uint8Array(chunk);
	}
	if (ArrayBuffer.isView(chunk)) {
		return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
	}
	return undefined;
}

// A read failure that JSG classifies as a disconnection (retryable but not
// overloaded) ends the stream instead of failing the EventSource.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/per_isolate/eventsource/eventsource.ts#L355-L370
function isDisconnection(error: unknown): boolean {
	if ((typeof error !== "object" && typeof error !== "function") || error === null) return false;
	return !Reflect.get(error, "overloaded") && Boolean(Reflect.get(error, "retryable"));
}

function isDisturbed(stream: object): boolean {
	const check: unknown = Reflect.get(nodeStream, "isDisturbed");
	return typeof check === "function" && Reflect.apply(check, undefined, [stream]) === true;
}

function trusted<Value extends Event>(event: Value): Value {
	Object.defineProperty(event, "isTrusted", { configurable: true, enumerable: true, value: true });
	return event;
}

// The class of the 'open' event an EventSource fires. It is not a global.
class OpenEvent extends Event {}

let requireSource: (receiver: unknown) => void;

// Mirrors workerd's EventSource: a fetch-driven event-stream parser with
// reconnection, plus EventSource.from() for an existing stream. Every member
// is brand-checked, and the class has JSG's shape.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/per_isolate/eventsource/eventsource.ts#L380-L818
export class EventSource extends NodeEventTarget {
	declare static readonly CONNECTING: 0;
	declare static readonly OPEN: 1;
	declare static readonly CLOSED: 2;
	declare static readonly from: (readable: ReadableStream<Uint8Array>) => EventSource;
	declare readonly CONNECTING: 0;
	declare readonly OPEN: 1;
	declare readonly CLOSED: 2;

	#readyState: ReadyState = CONNECTING;
	#closeCalled = false;
	#url: string | undefined;
	#origin: string | null = null;
	#fetcher: Fetcher | undefined;
	#controller = new AbortController();
	#reader: Reader | undefined;
	#lastEventId = "";
	#reconnectionTime = DEFAULT_RECONNECTION_TIME;
	#previousNoBody = false;

	static {
		requireSource = (receiver): void => {
			if (typeof receiver !== "object" || receiver === null || !(#readyState in receiver)) {
				throw new TypeError(illegalInvocationMessage);
			}
		};
	}

	constructor(url?: string, init?: EventSourceInit, source?: typeof fromStream) {
		if (source === fromStream) {
			beginHiddenEventTarget();
			super();
			endHiddenEventTarget();
			return;
		}
		// Converted as JSG converts the arguments, before anything is checked.
		// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/per_isolate/eventsource/eventsource.ts#L408-L468
		if (url === undefined) {
			throw new TypeError(
				"Failed to construct 'EventSource': constructor parameter 1 is not of type 'string'.",
			);
		}
		const urlString = `${url}`;
		let withCredentials = false;
		let fetcher: unknown;
		if (init !== undefined && init !== null) {
			if (typeof init !== "object" && typeof init !== "function") {
				throw new TypeError(
					"Failed to construct 'EventSource': constructor parameter 2 is not of type 'EventSourceInit'.",
				);
			}
			withCredentials = Boolean(Reflect.get(init, "withCredentials"));
			fetcher = Reflect.get(init, "fetcher");
			if (fetcher !== undefined && !isFetcher(fetcher)) {
				throw new TypeError(
					"Incorrect type for the 'fetcher' field on 'EventSourceInit': the provided value is not of type 'Fetcher'.",
				);
			}
		}
		requireRequestContext();
		if (withCredentials) {
			throw new DOMException(
				"The init.withCredentials option is not supported. It must be false or undefined.",
				"NotSupportedError",
			);
		}
		const parsed = NodeURL.parse(urlString);
		if (parsed === null) {
			throw new DOMException(
				`Cannot open an EventSource to '${urlString}'. The URL is invalid.`,
				"SyntaxError",
			);
		}
		beginHiddenEventTarget();
		super();
		endHiddenEventTarget();
		this.#url = parsed.href;
		this.#origin = parsed.origin;
		this.#fetcher = isFetcher(fetcher) ? fetcher : undefined;
		this.#connect();
	}

	static fromStream(readable: unknown): EventSource {
		if (!(readable instanceof ReadableStream)) {
			throw new TypeError(
				"Failed to execute 'from' on 'EventSource': parameter 1 is not of type 'JsReadableStream'.",
			);
		}
		requireRequestContext();
		if (call(readableStreamLocked, readable) === true) {
			throw new TypeError("This ReadableStream is locked.");
		}
		if (isDisturbed(readable)) {
			throw new TypeError("This ReadableStream has already been read from.");
		}
		const eventSource = new EventSource(undefined, undefined, fromStream);
		eventSource.#read(readable, false);
		return eventSource;
	}

	close(): void {
		requireSource(this);
		if (this.#closeCalled) return;
		this.#closeCalled = true;
		call(abortControllerAbort, this.#controller);
		this.#readyState = CLOSED;
		this.#cancelReader(undefined);
	}

	get url(): string {
		requireSource(this);
		return this.#url ?? "";
	}

	get withCredentials(): boolean {
		requireSource(this);
		return false;
	}

	get readyState(): number {
		requireSource(this);
		return this.#readyState;
	}

	get onopen(): unknown {
		requireSource(this);
		return getEventHandlerAttribute(this, "open");
	}

	set onopen(value: unknown) {
		requireSource(this);
		setEventHandlerAttribute(this, "open", value);
	}

	get onmessage(): unknown {
		requireSource(this);
		return getEventHandlerAttribute(this, "message");
	}

	set onmessage(value: unknown) {
		requireSource(this);
		setEventHandlerAttribute(this, "message", value);
	}

	get onerror(): unknown {
		requireSource(this);
		return getEventHandlerAttribute(this, "error");
	}

	set onerror(value: unknown) {
		requireSource(this);
		setEventHandlerAttribute(this, "error", value);
	}

	#signal(): AbortSignal {
		return call(abortControllerSignal, this.#controller);
	}

	#connect(): void {
		const url = this.#url;
		if (url === undefined || this.#readyState === CLOSED) return;
		// A null-prototype record, so that converting it reads nothing user
		// code can patch.
		const headers: Record<string, string> = Object.create(null);
		headers.accept = "text/event-stream";
		headers["cache-control"] = "no-cache";
		if (this.#lastEventId !== "") headers["last-event-id"] = this.#lastEventId;
		const init = { headers, signal: this.#signal() };
		let response: Promise<InstanceType<typeof globalThis.Response>>;
		try {
			response =
				this.#fetcher === undefined ? fetch(url, init) : this.#fetcher.fetch(url, init);
		} catch (error: unknown) {
			response = Promise.reject(error);
		}
		then(
			response,
			(value) => this.#onResponse(value),
			(error: unknown) => this.#notifyError(error),
		);
	}

	#onResponse(response: object): void {
		if (this.#readyState === CLOSED) return;
		// Failures that no reconnection could cure.
		const fail = (message: string): void =>
			this.#notifyError(new DOMException(message, "AbortError"));
		if (call(responseOk, response) !== true) {
			fail(`The response status code was ${String(call(responseStatus, response))}.`);
			return;
		}
		const contentType: string | null = call(
			headersGet,
			call(responseHeaders, response),
			"content-type",
		);
		if (contentType === null) {
			fail("No content type header was present in the response.");
			return;
		}
		if (!isEventStream(contentType)) {
			fail(`The content type '${contentType}' is invalid.`);
			return;
		}
		if (call(responseRedirected, response) === true) {
			const parsed = NodeURL.parse(String(call(responseUrl, response)));
			if (parsed !== null) {
				this.#url = parsed.href;
				this.#origin = parsed.origin;
			}
		}
		const body: ReadableStream<Uint8Array> | null = call(responseBody, response);
		if (body !== null) {
			this.#read(body, true);
		} else if (this.#previousNoBody) {
			// Likely a bug in the server, or along the way to it.
			this.#notifyError(new Error("The server provided no content."));
		} else {
			this.#previousNoBody = true;
			this.#notifyError(new Error("The server provided no content. Will try reconnecting."), true);
			this.#reconnect();
		}
	}

	#reconnect(): void {
		if (this.#readyState === CLOSED) return;
		this.#readyState = CONNECTING;
		this.#controller = new AbortController();
		const signal = this.#signal();
		const timer = setTimeout(() => this.#connect(), this.#reconnectionTime);
		signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
	}

	// Opens the EventSource and reads `stream` until it ends or fails, or the
	// EventSource closes. Messages are dispatched from the reaction to the
	// read that produced them, each only while the EventSource is open.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/per_isolate/eventsource/eventsource.ts#L651-L719
	#read(stream: ReadableStream<Uint8Array>, withReconnection: boolean): void {
		this.#notifyOpen();
		if (this.#readyState === CLOSED) return;
		const reader: Reader = call(readableStreamGetReader, stream);
		this.#reader = reader;
		const decoder = new NodeTextDecoder();
		const parser = new EventStreamParser(this.#lastEventId);
		const isCurrentRead = (): boolean => this.#reader === reader && this.#readyState !== CLOSED;
		const onEnd = (): void => {
			this.#reader = undefined;
			this.#notifyError(new Error("The server disconnected."), withReconnection);
			if (withReconnection) this.#reconnect();
		};
		const readNext = (): void => {
			then(
				call<Promise<{ done: boolean; value?: unknown }>>(readerRead, reader),
				(result) => {
					if (!isCurrentRead()) return;
					if (result.done) {
						onEnd();
						return;
					}
					const bytes = chunkBytes(result.value);
					if (bytes === undefined) {
						this.#notifyError(new TypeError(notBytesMessage));
						return;
					}
					const messages: Message[] = [];
					parser.feed(call(textDecoderDecode, decoder, bytes, { stream: true }), messages);
					this.#lastEventId = parser.lastEventId;
					if (parser.retry !== undefined) this.#reconnectionTime = parser.retry;
					this.#notifyMessages(messages);
					if (isCurrentRead()) readNext();
				},
				(error: unknown) => {
					if (!isCurrentRead()) return;
					if (isDisconnection(error)) onEnd();
					else this.#notifyError(error);
				},
			);
		};
		readNext();
	}

	#cancelReader(reason: unknown): void {
		const reader = this.#reader;
		if (reader === undefined) return;
		this.#reader = undefined;
		then(
			call<Promise<void>>(readerCancel, reader, reason),
			() => undefined,
			() => undefined,
		);
	}

	#notifyOpen(): void {
		if (this.#readyState === CLOSED) return;
		this.#readyState = OPEN;
		const errors = dispatchEventWithPolicy(this, trusted(new OpenEvent("open")), "report");
		// An 'open' listener threw; its exception was reported. Fail fast.
		if (errors.threw) this.#notifyError(errors.error);
	}

	#notifyMessages(messages: readonly Message[]): void {
		const origin = this.#url === undefined ? null : this.#origin;
		for (let index = 0; index < messages.length; index++) {
			if (this.#readyState === CLOSED) return;
			const message = messages[index];
			if (message === undefined) continue;
			const event = trusted(
				new MessageEvent(message.type, {
					data: message.data,
					lastEventId: message.lastEventId,
					origin,
				}),
			);
			const errors = dispatchEventWithPolicy(this, event, "report");
			if (errors.threw) {
				// A listener threw; its exception was reported, and the remaining
				// listeners still ran. Fail fast, dropping the remaining messages.
				this.#notifyError(errors.error);
				return;
			}
		}
	}

	// Errors the EventSource: aborts its connection, moves it to CONNECTING if
	// it will reconnect or else CLOSED, and fires 'error'. A throwing 'error'
	// listener has its exception reported and nothing more.
	#notifyError(error: unknown, reconnecting = false): void {
		if (this.#readyState === CLOSED) return;
		call(abortControllerAbort, this.#controller, error);
		if (reconnecting) {
			this.#readyState = CONNECTING;
		} else {
			this.#readyState = CLOSED;
			this.#cancelReader(error);
		}
		dispatchEventWithPolicy(this, trusted(new ErrorEvent("error", { error })), "report");
	}
}

// The rest gives the class JSG's shape: enumerable members, anonymous
// accessor functions of length 0, configurable constants on the prototype and
// then the constructor, from() after them, the constructor property after the
// constants, and the runtime-class marks followed by disposal.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/per_isolate/eventsource/eventsource.ts#L826-L952
const prototype = EventSource.prototype;
Object.defineProperty(prototype, "close", { enumerable: true });
for (const name of ["url", "withCredentials", "readyState", "onopen", "onmessage", "onerror"]) {
	const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
	setNameAndLength(descriptor?.get, "", 0);
	setNameAndLength(descriptor?.set, "", 0);
	Object.defineProperty(prototype, name, { enumerable: true });
}
function constant(value: number): PropertyDescriptor {
	return { configurable: true, enumerable: true, value, writable: false };
}
const constants = {
	CONNECTING: constant(CONNECTING),
	OPEN: constant(OPEN),
	CLOSED: constant(CLOSED),
};
Object.defineProperties(prototype, constants);
Reflect.deleteProperty(prototype, "constructor");
Object.defineProperty(prototype, "constructor", {
	configurable: true,
	enumerable: false,
	value: EventSource,
	writable: true,
});
const from = EventSource.fromStream;
Reflect.deleteProperty(EventSource, "fromStream");
setNameAndLength(from, "from", 0);
Object.defineProperties(EventSource, {
	...constants,
	from: { configurable: true, enumerable: true, value: from, writable: true },
});
setNameAndLength(EventSource, "EventSource", 0);
markAsRuntimeClass(prototype, "EventSource");

// Disposal calls this class's close() directly, through an anonymous
// function of its own, as JSG_DISPOSE installs it.
const eventSourceClose = prototype.close;
const dispose = function (this: EventSource): void {
	requireSource(this);
	Reflect.apply(eventSourceClose, this, []);
};
setNameAndLength(dispose, "", 0);
Object.defineProperty(prototype, Symbol.dispose, {
	configurable: true,
	enumerable: false,
	value: dispose,
	writable: true,
});
hideEventTargetState(prototype);
