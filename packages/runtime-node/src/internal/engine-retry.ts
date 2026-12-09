// Retries a Durable Object call whose request never reached the Rivet Engine, as Cloudflare retries
// a call that failed before it reached the object. The retry runs in the Engine dispatcher, under
// every request that a call through a stub makes: the key lookup, the token, and the call itself.
// https://developers.cloudflare.com/durable-objects/best-practices/automatic-retries/
import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingHttpHeaders } from "node:http";
import type { Duplex } from "node:stream";

import type { Dispatcher } from "undici";

/** A stub's `retry` option, with workerd's names. */
export interface EngineRetryOptions {
	maxRetries?: number;
	timeoutMs?: number;
}

// Cloudflare's defaults: up to 4 retries, and no retry starts later than 10 s after the call.
// https://developers.cloudflare.com/durable-objects/best-practices/automatic-retries/
const defaultMaxRetries = 4;
const defaultTimeoutMs = 10_000;

// Each retry waits a random delay from its range; later retries reuse the last range.
// https://github.com/cloudflare/workerd/blob/d7fcb3b07fe1546eca665bb1cae04f2c65a49b2e/src/workerd/api/actor-call-retry.c%2B%2B#L21-L29
const backoffRanges: readonly (readonly [number, number])[] = [
	[0, 500],
	[0, 1_000],
	[1_000, 3_000],
	[2_000, 4_000],
];

/** The calls from this process to one object, which the object runs in order. */
export interface EngineCallChannel {
	/** The lowest sequence of a call that failed before the object answered it. */
	readonly failedSequence: number;
}

/** One call through a stub. All requests of the call share its retry count and deadline. */
interface EngineCall {
	readonly options: EngineRetryOptions | undefined;
	readonly signal: AbortSignal;
	readonly channel: EngineCallChannel;
	readonly sequence: number;
	readonly startedAt: number;
	retries: number;
}

// The call reaches the dispatcher through the async context, because a call goes through RPC,
// fetch and RivetKit code that knows nothing of the stub.
const engineCalls = new AsyncLocalStorage<EngineCall>();

/**
 * Runs one call through a stub. Engine requests made outside a call, such as a Worker's own
 * fetch() to the Engine, are never retried, as Cloudflare never retries a Worker's fetch().
 */
export function runEngineCall<T>(
	options: EngineRetryOptions | undefined,
	signal: AbortSignal,
	channel: EngineCallChannel,
	sequence: number,
	callback: () => T,
): T {
	return engineCalls.run({ channel, options, retries: 0, sequence, signal, startedAt: performance.now() }, callback);
}

// The object runs a call only after every earlier call of its channel, so once an earlier call
// failed, a resent call would wait for it at the object forever.
function mayResend(call: EngineCall): boolean {
	return call.channel.failedSequence > call.sequence;
}

/**
 * Throws a TypeError for a value that is not a number, and a RangeError outside workerd's ranges,
 * with workerd's messages.
 */
// https://github.com/cloudflare/workerd/blob/d7fcb3b07fe1546eca665bb1cae04f2c65a49b2e/src/workerd/api/actor.c%2B%2B#L28-L44
// https://github.com/cloudflare/workerd/blob/d7fcb3b07fe1546eca665bb1cae04f2c65a49b2e/src/workerd/jsg/util.c%2B%2B#L860-L862
export function validateEngineRetryOptions(options: EngineRetryOptions): EngineRetryOptions {
	const { maxRetries, timeoutMs } = options;
	checkInteger("maxRetries", maxRetries, 0, 10);
	checkInteger("timeoutMs", timeoutMs, 500, 60_000);
	return {
		...(maxRetries === undefined ? {} : { maxRetries }),
		...(timeoutMs === undefined ? {} : { timeoutMs }),
	};
}

function checkInteger(name: string, value: unknown, min: number, max: number): void {
	if (value === undefined) return;
	if (typeof value !== "number") {
		throw new TypeError(
			`Incorrect type for the '${name}' field on 'RetryOptions': the provided value is not of type 'number'.`,
		);
	}
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new RangeError(`retry.${name} must be an integer between ${min} and ${max}`);
	}
}

// Errors that only connecting raises, so no byte of the request was written. Happy eyeballs fails
// with an AggregateError that carries the first address's code (see happy-eyeballs.ts).
// https://github.com/nodejs/undici/blob/5e541e0b9df7563e5766bbd469fbfe383d9ae6ca/lib/core/errors.js#L21-L27
const neverSentCodes = new Set(["ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);
// The connection broke after it opened, so the Engine may have read the request. It is not resent.
const lostCodes = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);

const engineUnreachable = Symbol("engineUnreachable");

/**
 * Retries the Engine requests of a call through a stub that fail before they are sent. A failure
 * that may have reached the Engine, and every HTTP response, goes to the caller as is.
 * `engineStopped` returns the signal that aborts when the clients of an Engine origin are
 * disposed, or undefined for an origin that is not the Engine's.
 */
export function retryEngineConnects(
	engineStopped: (origin: Dispatcher.DispatchOptions["origin"]) => AbortSignal | undefined,
): Dispatcher.DispatcherComposeInterceptor {
	return (dispatch) => (options, handler) => {
		const call = engineCalls.getStore();
		if (call === undefined) return dispatch(options, handler);
		return dispatch(options, new EngineRequestHandler(dispatch, options, handler, call, engineStopped));
	};
}

class EngineRequestHandler implements Dispatcher.DispatchHandler {
	#firstError: Error | undefined;

	constructor(
		readonly dispatch: Dispatcher["dispatch"],
		readonly options: Dispatcher.DispatchOptions,
		readonly handler: Dispatcher.DispatchHandler,
		readonly call: EngineCall,
		readonly engineStopped: (origin: Dispatcher.DispatchOptions["origin"]) => AbortSignal | undefined,
	) {}

	onRequestStart(controller: Dispatcher.DispatchController, context: unknown): void {
		this.handler.onRequestStart?.(controller, context);
	}

	onRequestUpgrade(
		controller: Dispatcher.DispatchController,
		statusCode: number,
		headers: IncomingHttpHeaders,
		socket: Duplex,
	): void {
		this.handler.onRequestUpgrade?.(controller, statusCode, headers, socket);
	}

	// fetch() records its timing here.
	onResponseStarted(): void {
		this.handler.onResponseStarted?.();
	}

	onResponseStart(
		controller: Dispatcher.DispatchController,
		statusCode: number,
		headers: IncomingHttpHeaders,
		statusMessage?: string,
	): void {
		this.handler.onResponseStart?.(controller, statusCode, headers, statusMessage);
	}

	onResponseData(controller: Dispatcher.DispatchController, chunk: Buffer): void {
		this.handler.onResponseData?.(controller, chunk);
	}

	onResponseEnd(controller: Dispatcher.DispatchController, trailers: IncomingHttpHeaders): void {
		this.handler.onResponseEnd?.(controller, trailers);
	}

	onResponseError(controller: Dispatcher.DispatchController, error: Error): void {
		const code: unknown = Reflect.get(error, "code");
		const neverSent = neverSentCodes.has(code as string);
		const stopped = neverSent || lostCodes.has(code as string) ? this.engineStopped(this.options.origin) : undefined;
		if (stopped === undefined) {
			this.handler.onResponseError?.(controller, error);
			return;
		}
		// A request that may have run is never resent. Cloudflare marks it retryable for the app to
		// decide, and an error after an earlier retry wins over that retry's error.
		if (!neverSent) {
			this.handler.onResponseError?.(controller, markEngineUnreachable(error));
			return;
		}
		this.#firstError ??= error;
		const { call } = this;
		const maxRetries = call.options?.maxRetries ?? defaultMaxRetries;
		const deadline = call.startedAt + (call.options?.timeoutMs ?? defaultTimeoutMs);
		const [min, max] = backoffRanges[Math.min(call.retries, backoffRanges.length - 1)]!;
		const backoff = min + Math.random() * (max - min);
		// dispatcher.request() passes the request's signal; fetch() aborts a request when it starts.
		const requestSignal: unknown = Reflect.get(this.options, "signal");
		const signals = [stopped, call.signal, requestSignal].filter((s) => s instanceof AbortSignal);
		// Cloudflare throws the first error once retries run out.
		if (
			call.retries >= maxRetries ||
			performance.now() + backoff > deadline ||
			signals.some((s) => s.aborted) ||
			!mayResend(call)
		) {
			this.handler.onResponseError?.(controller, markEngineUnreachable(this.#firstError));
			return;
		}
		call.retries++;
		void waitUnlessAborted(backoff, signals).then((waited) => {
			if (waited && mayResend(call)) this.dispatch(this.options, this);
			else this.handler.onResponseError?.(controller, markEngineUnreachable(this.#firstError!));
		});
	}
}

/** Waits `ms`. Resolves false as soon as a signal aborts. */
function waitUnlessAborted(ms: number, signals: AbortSignal[]): Promise<boolean> {
	return new Promise((resolve) => {
		const done = (waited: boolean): void => {
			clearTimeout(timer);
			for (const signal of signals) signal.removeEventListener("abort", onAbort);
			resolve(waited);
		};
		const onAbort = (): void => done(false);
		const timer = setTimeout(() => done(true), ms);
		for (const signal of signals) signal.addEventListener("abort", onAbort, { once: true });
	});
}

function markEngineUnreachable(error: Error): Error {
	Object.defineProperty(error, engineUnreachable, { configurable: true, value: true });
	return error;
}

/**
 * Sets `retryable` on the error of a call through a stub when the Engine could not be reached:
 * retries ran out, or the connection broke after the request was sent. RivetKit and fetch() wrap
 * the network error, so its `cause` chain is searched.
 */
// https://developers.cloudflare.com/durable-objects/best-practices/error-handling/
export function markRetryableEngineError(error: unknown): void {
	for (let cause: unknown = error, depth = 0; cause instanceof Error && depth < 8; depth++) {
		if (Reflect.get(cause, engineUnreachable) === true) {
			if (error instanceof Error) {
				Object.defineProperty(error, "retryable", { configurable: true, enumerable: false, value: true, writable: true });
			}
			return;
		}
		cause = Reflect.get(cause, "cause");
	}
}
