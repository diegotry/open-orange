// The user tracing API behind `ctx.tracing` and `cloudflare:workers`. Orange
// has no trace collector, so every request is untraced. For an untraced request
// workerd hands out no-op spans: callbacks still run and return their result,
// and attributes, exceptions, names, statuses, and links are dropped.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/tracing.c%2B%2B#L176-L198
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/tracing.c%2B%2B#L320-L359
import { AsyncLocalStorage } from "node:async_hooks";

import { currentExecutionContext, type ExecutionContext } from "../../context.js";
import { markAsRuntimeClass } from "../../globals/runtime-class.js";

// OpenTelemetry's attribute values: a primitive, or an array of one primitive type.
type SpanAttributeValue =
	| boolean
	| number
	| string
	| (boolean | null | undefined)[]
	| (number | null | undefined)[]
	| (string | null | undefined)[];

export interface TracingSpanContext {
	traceId: string;
	spanId: string;
	traceFlags: number;
}

export interface TracingSpanLink {
	context: TracingSpanContext;
	attributes?: Record<string, SpanAttributeValue | undefined>;
	droppedAttributesCount?: number;
}

export interface TracingSpanStatus {
	code: "unset" | "ok" | "error";
	message?: string;
}

const spanToken = Symbol("OpenOrangeSpan");

export class Span {
	constructor(token?: symbol) {
		// Workerd gives Span no JavaScript constructor.
		if (token !== spanToken) throw new TypeError("Illegal constructor");
	}

	get isTraced(): boolean {
		return false;
	}

	setAttribute(_key: string, _value?: SpanAttributeValue): this {
		return this;
	}

	setAttributes(
		_attributes: Record<string, SpanAttributeValue | undefined>,
	): this {
		return this;
	}

	// An untraced span has the null trace and span IDs.
	// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/workerd/api/tracing.c%2B%2B#L54-L74
	spanContext(): TracingSpanContext {
		return { traceId: "0".repeat(32), spanId: "0".repeat(16), traceFlags: 0 };
	}

	recordException(_exception: unknown): void {}

	updateName(_name: string): this {
		return this;
	}

	// Workerd checks the status code even when the span is not traced.
	// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/workerd/api/tracing.c%2B%2B#L644-L655
	setStatus(status: TracingSpanStatus): this {
		const code: unknown = status?.code;
		if (code !== "unset" && code !== "ok" && code !== "error") {
			throw new TypeError("Span status code must be 'unset', 'ok', or 'error'.");
		}
		return this;
	}

	// An untraced span drops links before it reads them.
	// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/workerd/api/tracing.c%2B%2B#L599-L625
	addLink(_link: TracingSpanLink): this {
		return this;
	}

	addLinks(_links: readonly TracingSpanLink[]): this {
		return this;
	}

	end(): void {}
}

// The span that enterSpan(), startActiveSpan(), or withActiveSpan() made active for the code
// they run, and the span of each event that has no such span.
const activeSpan = new AsyncLocalStorage<Span>();
const invocationSpans = new WeakMap<ExecutionContext, Span>();

// Workerd calls the callback with the span followed by the extra arguments.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/tracing.c%2B%2B#L376-L400
function runSpan<Result, Args extends unknown[]>(
	method: string,
	callback: (span: Span, ...args: Args) => Result,
	args: Args,
): Result {
	if (typeof callback !== "function") {
		throw new TypeError(
			`Failed to execute '${method}' on 'Tracing': parameter 2 is not of type 'Function'.`,
		);
	}
	const span = new Span(spanToken);
	return activeSpan.run(span, () => Reflect.apply(callback, globalThis, [span, ...args]));
}

export class Tracing {
	get Span(): typeof Span {
		return Span;
	}

	enterSpan<Result, Args extends unknown[]>(
		_name: string,
		callback: (span: Span, ...args: Args) => Result,
		...args: Args
	): Result {
		return runSpan("enterSpan", callback, args);
	}

	startActiveSpan<Result, Args extends unknown[]>(
		_name: string,
		callback: (span: Span, ...args: Args) => Result,
		...args: Args
	): Result {
		return runSpan("startActiveSpan", callback, args);
	}

	startSpan(_name: string): Span {
		return new Span(spanToken);
	}

	// The active span, else the event's own span, which stays the same object for the whole
	// event. Outside an event there is none.
	// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/workerd/api/tracing.c%2B%2B#L920-L980
	getActiveSpan(): Span | undefined {
		const active = activeSpan.getStore();
		if (active !== undefined) return active;
		const context = currentExecutionContext();
		if (context === undefined) return undefined;
		let span = invocationSpans.get(context);
		if (span === undefined) {
			span = new Span(spanToken);
			invocationSpans.set(context, span);
		}
		return span;
	}

	// Runs callback(...args) with `span` active. It neither ends the span nor awaits the result.
	// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/workerd/api/tracing.c%2B%2B#L901-L918
	withActiveSpan<Result, Args extends unknown[]>(
		span: Span,
		callback: (...args: Args) => Result,
		...args: Args
	): Result {
		if (!(span instanceof Span)) {
			throw new TypeError(
				"Failed to execute 'withActiveSpan' on 'Tracing': parameter 1 is not of type 'Span'.",
			);
		}
		if (typeof callback !== "function") {
			throw new TypeError(
				"Failed to execute 'withActiveSpan' on 'Tracing': parameter 2 is not of type 'Function'.",
			);
		}
		return activeSpan.run(span, () => Reflect.apply(callback, globalThis, args));
	}
}

// ctx.tracing is a JSG resource type in workerd, tagged with its class name.
markAsRuntimeClass(Tracing.prototype, "Tracing");

export const tracing = new Tracing();
