// Converts the arguments of the stream constructors as workerd's C++ streams
// do, then hands Node.js plain, null-prototype dictionaries it accepts as is.
//
// workerd converts each argument as a jsg dictionary, member by member in
// declaration order, the source or sink before the strategies. Each member
// has a jsg type: strings, ints, uint64s and functions, each with its own
// conversion error.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/common.h#L84-L196

type Dictionary = object;

// Captured, so a Worker that replaces these globals does not change how
// stream arguments convert.
const toNumber = Number;
const isFiniteNumber = Number.isFinite;
const trunc = Math.trunc;
const toBigInt = BigInt;
const toString = String;

function isDictionary(value: unknown): value is Dictionary {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

// jsg converts an omitted or null dictionary argument to an empty one, and
// rejects every other primitive.
function dictionary(value: unknown, constructor: string, index: number, type: string): Dictionary | undefined {
	if (value === undefined || value === null) return undefined;
	if (isDictionary(value)) return value;
	throw new TypeError(
		`Failed to construct '${constructor}': constructor parameter ${index} is not of type '${type}'.`,
	);
}

function member(source: Dictionary | undefined, name: string): unknown {
	return source === undefined ? undefined : Reflect.get(source, name);
}

function stringMember(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "symbol") throw new TypeError("Cannot convert a Symbol value to a string");
	return toString(value);
}

function functionMember(value: unknown, field: string, type: string): Function | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "function") return value;
	throw new TypeError(
		`Incorrect type for the '${field}' field on '${type}': the provided value is not of type 'function'.`,
	);
}

// jsg's int conversion: non-finite values become 0, others truncate.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/jsg/value.h#L226-L249
export function toInt(value: unknown): number {
	const number = toNumber(value);
	if (!isFiniteNumber(number)) return 0;
	const truncated = trunc(number);
	if (truncated > 2_147_483_647 || truncated < -2_147_483_648) {
		throw new TypeError(
			"Value out of range. Must be between -2147483648 and 2147483647 (inclusive).",
		);
	}
	return truncated;
}

const uint64Limit = 2n ** 64n;

// jsg's uint64 conversion: a lossless bigint, or a finite non-negative
// number below 2^64 that truncates.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/jsg/value.h#L291-L322
export function toUint64(value: unknown): bigint {
	if (typeof value === "bigint") {
		if (value < 0n || value >= uint64Limit) {
			throw new TypeError(
				"The value cannot be converted because it is either negative and this API expects a positive bigint, or the value would be truncated.",
			);
		}
		return value;
	}
	const number = toNumber(value);
	if (!isFiniteNumber(number)) {
		throw new TypeError("The value cannot be converted because it is not an integer.");
	}
	if (!(number >= 0)) {
		throw new TypeError(
			"The value cannot be converted because it is negative and this API expects a positive bigint.",
		);
	}
	if (number >= 2 ** 64) {
		throw new TypeError("Value out of range. Must be less than or equal to 18446744073709551615.");
	}
	return toBigInt(trunc(number));
}

function optionalUint64(value: unknown): bigint | undefined {
	return value === undefined ? undefined : toUint64(value);
}

interface Strategy {
	highWaterMark: bigint | number | undefined;
	size: Function | undefined;
}

// workerd converts a highWaterMark as a uint64, so Infinity throws. Orange
// accepts Infinity, as the Streams spec does, and converts every other value
// as workerd does.
function highWaterMarkMember(value: unknown): bigint | number | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "bigint") return toUint64(value);
	const number = toNumber(value);
	return number === Infinity ? number : toUint64(number);
}

function strategyMembers(value: unknown, constructor: string, index: number): Strategy | undefined {
	const strategy = dictionary(value, constructor, index, "StreamQueuingStrategy");
	if (strategy === undefined) return undefined;
	const highWaterMark = highWaterMarkMember(member(strategy, "highWaterMark"));
	const size = functionMember(member(strategy, "size"), "size", "StreamQueuingStrategy");
	return { highWaterMark, size };
}

// workerd's size algorithm returns a uint64, so a size() result converts as
// one: fractions truncate and NaN, Infinity and negatives throw TypeError.
function integerSize(size: Function): (chunk: unknown) => number {
	return (chunk: unknown): number => toNumber(toUint64(Reflect.apply(size, undefined, [chunk])));
}

function nodeStrategy(highWaterMark: number, size?: (chunk: unknown) => number): object {
	const strategy: Record<string, unknown> = Object.create(null);
	strategy.highWaterMark = highWaterMark;
	if (size !== undefined) strategy.size = size;
	return strategy;
}

// Calls an underlying algorithm with the original object as `this`.
function bound(algorithm: Function | undefined, target: Dictionary | undefined): Function | undefined {
	if (algorithm === undefined) return undefined;
	return (...args: unknown[]): unknown => Reflect.apply(algorithm, target, args);
}

// workerd converts a synchronous throw from start() into a rejected promise,
// so the stream ends up errored instead of the constructor throwing.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/standard.c%2B%2B#L672-L710
function asyncStart(
	start: Function | undefined,
	target: Dictionary | undefined,
	onController: (controller: unknown) => void,
): (controller: unknown) => unknown {
	return (controller: unknown): unknown => {
		onController(controller);
		if (start === undefined) return undefined;
		try {
			return Reflect.apply(start, target, [controller]);
		} catch (error: unknown) {
			return Promise.reject(error);
		}
	};
}

function thenMethod(value: unknown): Function | undefined {
	if (!isDictionary(value)) return undefined;
	const then: unknown = Reflect.get(value, "then");
	return typeof then === "function" ? then : undefined;
}

interface StartGate {
	readonly start: (controller: unknown) => unknown;
	/**
	 * Holds an algorithm back until start() has settled. After a failed
	 * start, onFailure answers instead, or the algorithm runs anyway.
	 */
	gate(algorithm: Function | undefined, onFailure?: (reason: unknown) => unknown): Function | undefined;
}

// workerd reacts to the promise start() returns directly, where Node.js
// first resolves a new promise with it, which takes two more microtasks. So
// Node.js is told start() finished at once, and the first pull() or write()
// waits for the start promise behind a reaction registered on it during
// construction.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/standard.c%2B%2B#L672-L710
function gatedStart(
	startAlgorithm: Function | undefined,
	startTarget: Dictionary | undefined,
	onController: (controller: unknown) => void,
	onStartFailure: (controller: unknown, reason: unknown) => void,
): StartGate {
	// Dropped once start() has run, so a pending start promise does not keep
	// the underlying object alive.
	let start = startAlgorithm;
	let target = startTarget;
	const state: StartState = { settled: true, failure: undefined, waiters: [] };
	return {
		start(controller: unknown): unknown {
			onController(controller);
			const algorithm = start;
			const receiver = target;
			start = undefined;
			target = undefined;
			if (algorithm === undefined) return undefined;
			let result: unknown;
			try {
				result = Reflect.apply(algorithm, receiver, [controller]);
			} catch (error: unknown) {
				return Promise.reject(error);
			}
			const then = thenMethod(result);
			if (then === undefined) return result;
			state.settled = false;
			Reflect.apply(then, result, [
				() => settleStart(state),
				(reason: unknown) => {
					state.failure = { reason };
					onStartFailure(controller, reason);
					settleStart(state);
				},
			]);
			return undefined;
		},
		gate(algorithm, onFailure) {
			if (algorithm === undefined) return undefined;
			return (...args: unknown[]): unknown => {
				if (state.settled) return runGated(state, algorithm, onFailure, args);
				return new Promise((resolve) => {
					state.waiters.push(() => resolve(runGated(state, algorithm, onFailure, args)));
				});
			};
		},
	};
}

// The start gate's helpers live at module level: tsx's keepNames defines a
// name on every named closure it creates, with a descriptor literal that a
// Worker's additions to Object.prototype can break.
interface StartState {
	settled: boolean;
	failure: { readonly reason: unknown } | undefined;
	readonly waiters: (() => void)[];
}

function settleStart(state: StartState): void {
	state.settled = true;
	for (const waiter of state.waiters.splice(0)) waiter();
}

function runGated(
	state: StartState,
	algorithm: Function,
	onFailure: ((reason: unknown) => unknown) | undefined,
	args: unknown[],
): unknown {
	return state.failure === undefined || onFailure === undefined
		? Reflect.apply(algorithm, undefined, args)
		: onFailure(state.failure.reason);
}

function rejectWith(reason: unknown): Promise<never> {
	return Promise.reject(reason);
}

/**
 * Marks a WritableStream's controller started at once, and returns what its
 * start algorithm must return so that Node.js never starts it a second time.
 * stream-compat installs it where Node.js's controller state is reachable.
 */
type StartNow = (controller: unknown) => { readonly result: unknown } | undefined;

let startWritableNow: StartNow | undefined;

export function setWritableStartNow(startNow: StartNow): void {
	startWritableNow = startNow;
}

export interface ConvertedArguments {
	readonly args: unknown[];
	readonly expectedLength: bigint | undefined;
}

// workerd gives a byte stream a 4096-byte autoAllocateChunkSize unless its
// source sets one, so default reads still expose controller.byobRequest.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/standard.c%2B%2B#L3290-L3340
const defaultAutoAllocateChunkSize = 4096;

const controllerError = (controller: unknown, reason: unknown): void => {
	const error: unknown = isDictionary(controller) ? Reflect.get(controller, "error") : undefined;
	if (typeof error === "function") Reflect.apply(error, controller, [reason]);
};

export function convertReadableArguments(sourceArgument: unknown, strategyArgument: unknown): ConvertedArguments {
	const source = dictionary(sourceArgument, "ReadableStream", 1, "UnderlyingSource");
	const type = stringMember(member(source, "type"));
	const chunkSizeValue = member(source, "autoAllocateChunkSize");
	const autoAllocateChunkSize = chunkSizeValue === undefined ? undefined : toInt(chunkSizeValue);
	const start = functionMember(member(source, "start"), "start", "UnderlyingSource");
	const pull = functionMember(member(source, "pull"), "pull", "UnderlyingSource");
	const cancel = functionMember(member(source, "cancel"), "cancel", "UnderlyingSource");
	const expectedLength = optionalUint64(member(source, "expectedLength"));
	const strategy = strategyMembers(strategyArgument, "ReadableStream", 2);

	const bytes = type === "bytes";
	if (!bytes && type !== undefined && type !== "") {
		throw new TypeError(`"${type}" is not a valid type of ReadableStream.`);
	}
	const chunkSize = autoAllocateChunkSize ?? defaultAutoAllocateChunkSize;
	if (bytes && chunkSize <= 0) {
		throw new TypeError("The autoAllocateChunkSize option cannot be zero.");
	}

	let controller: unknown;
	const converted: Record<string, unknown> = Object.create(null);
	const startGate = gatedStart(
		start,
		source,
		(value) => {
			controller = value;
		},
		controllerError,
	);
	converted.start = startGate.start;
	converted.pull = startGate.gate(bound(pull, source), () => undefined);
	converted.cancel = bound(cancel, source);
	// A byte stream's strategy size is ignored, as in workerd.
	if (bytes) {
		converted.type = "bytes";
		converted.autoAllocateChunkSize = chunkSize;
		return {
			args: [converted, nodeStrategy(toNumber(strategy?.highWaterMark ?? 0n))],
			expectedLength,
		};
	}
	const size = strategy?.size;
	// A failing size() errors a value stream, drops the chunk, and its
	// enqueue() returns normally.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/standard.c%2B%2B#L2446-L2473
	const sizeAlgorithm =
		size === undefined
			? undefined
			: (chunk: unknown): number => {
					try {
						return integerSize(size)(chunk);
					} catch (error: unknown) {
						controllerError(controller, error);
						return 0;
					}
				};
	return {
		args: [converted, nodeStrategy(toNumber(strategy?.highWaterMark ?? 1n), sizeAlgorithm)],
		expectedLength,
	};
}

export function convertWritableArguments(sinkArgument: unknown, strategyArgument: unknown): ConvertedArguments {
	const sink = dictionary(sinkArgument, "WritableStream", 1, "UnderlyingSink");
	// The sink's type is converted and then ignored outside pedantic_wpt.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/standard.c%2B%2B#L4356-L4368
	stringMember(member(sink, "type"));
	const start = functionMember(member(sink, "start"), "start", "UnderlyingSink");
	const write = functionMember(member(sink, "write"), "write", "UnderlyingSink");
	const abort = functionMember(member(sink, "abort"), "abort", "UnderlyingSink");
	const close = functionMember(member(sink, "close"), "close", "UnderlyingSink");
	const strategy = strategyMembers(strategyArgument, "WritableStream", 2);

	const converted: Record<string, unknown> = Object.create(null);
	const startGate = gatedStart(start, sink, () => {}, controllerError);
	// A sink without start() is started when the constructor returns, so
	// write() and close() reach it in the same turn. Node.js starts it a
	// microtask later, as workerd does a sink with start().
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/standard.c%2B%2B#L707-L709
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/tests/streams/writable/AGENTS.md?plain=1#L21-L29
	converted.start =
		start === undefined
			? (controller: unknown): unknown => startWritableNow?.(controller)?.result
			: startGate.start;
	converted.write = startGate.gate(bound(write, sink), rejectWith);
	converted.abort = startGate.gate(bound(abort, sink));
	converted.close = startGate.gate(bound(close, sink), rejectWith);
	const size = strategy?.size;
	return {
		args: [
			converted,
			nodeStrategy(
				toNumber(strategy?.highWaterMark ?? 1n),
				size === undefined ? undefined : integerSize(size),
			),
		],
		expectedLength: undefined,
	};
}

export function convertTransformArguments(
	transformerArgument: unknown,
	writableStrategyArgument: unknown,
	readableStrategyArgument: unknown,
): ConvertedArguments {
	const transformer = dictionary(transformerArgument, "TransformStream", 1, "Transformer");
	const readableType = stringMember(member(transformer, "readableType"));
	const writableType = stringMember(member(transformer, "writableType"));
	const start = functionMember(member(transformer, "start"), "start", "Transformer");
	const transform = functionMember(member(transformer, "transform"), "transform", "Transformer");
	const flush = functionMember(member(transformer, "flush"), "flush", "Transformer");
	const cancel = functionMember(member(transformer, "cancel"), "cancel", "Transformer");
	const expectedLength = optionalUint64(member(transformer, "expectedLength"));
	const writableStrategy = strategyMembers(writableStrategyArgument, "TransformStream", 2);
	const readableStrategy = strategyMembers(readableStrategyArgument, "TransformStream", 3);

	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/standard.c%2B%2B#L4933-L4939
	if (readableType !== undefined) {
		throw new TypeError("transformer.readableType must be undefined.");
	}
	if (writableType !== undefined) {
		throw new TypeError("transformer.writableType must be undefined.");
	}

	const converted: Record<string, unknown> = Object.create(null);
	converted.start = asyncStart(start, transformer, () => {});
	converted.transform = bound(transform, transformer);
	converted.flush = bound(flush, transformer);
	converted.cancel = bound(cancel, transformer);
	const writableSize = writableStrategy?.size;
	const readableSize = readableStrategy?.size;
	// The readable side defaults to a highWaterMark of 0 only when its
	// strategy is omitted; an empty one takes the ReadableStream default.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/transform.c%2B%2B#L38-L58
	const readableHighWaterMark =
		readableStrategyArgument === undefined ? 0n : (readableStrategy?.highWaterMark ?? 1n);
	return {
		args: [
			converted,
			nodeStrategy(
				toNumber(writableStrategy?.highWaterMark ?? 1n),
				writableSize === undefined ? undefined : integerSize(writableSize),
			),
			nodeStrategy(
				toNumber(readableHighWaterMark),
				readableSize === undefined ? undefined : integerSize(readableSize),
			),
		],
		expectedLength,
	};
}
