// ReadableStream async iteration as workerd's jsg async iterators run it:
// every next() and return() is serialized behind the calls before it, a
// return() makes later calls report done at once, and a next() that rejects
// leaves the iterator open, so later calls reject with the stream's error.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/jsg/iterator.h#L929-L1027

function prototypeMethod(constructorName: string, name: string): Function | undefined {
	const constructor: unknown = Reflect.get(globalThis, constructorName);
	const prototype: unknown = typeof constructor === "function" ? Reflect.get(constructor, "prototype") : undefined;
	const method: unknown = typeof prototype === "object" && prototype !== null ? Reflect.get(prototype, name) : undefined;
	return typeof method === "function" ? method : undefined;
}

interface ReaderMethods {
	readonly getReader: Function;
	readonly read: Function;
	readonly cancel: Function;
	readonly releaseLock: Function;
}

// Captured at install, after Orange's own stream patches, so user code that
// patches the reader later does not reach the iterator.
let methods: ReaderMethods | undefined;

function readerMethods(): ReaderMethods {
	if (methods === undefined) throw new Error("OpenOrange stream iteration is not installed");
	return methods;
}

interface IteratorState {
	reader: object | undefined;
	readonly preventCancel: boolean;
	finished: boolean;
	returning: boolean;
	readonly pending: Promise<void>[];
}

type Step = { done: true; value?: unknown } | { done: false; value: unknown };

const states = new WeakMap<object, IteratorState>();

export function isStreamAsyncIterator(value: object): boolean {
	return states.has(value);
}

function stateOf(iterator: unknown): IteratorState {
	const state = typeof iterator === "object" && iterator !== null ? states.get(iterator) : undefined;
	if (state === undefined) throw new TypeError("Illegal invocation");
	return state;
}

const settled = (promise: Promise<unknown>): Promise<void> => promise.then(
	() => {},
	() => {},
);

function pushCurrent(state: IteratorState, promise: Promise<void>): void {
	const pop = (): void => {
		if (!state.finished) state.pending.shift();
	};
	const current = promise.then(pop, (error: unknown) => {
		pop();
		throw error;
	});
	current.catch(() => {});
	state.pending.push(current);
}

function done(value?: unknown): Promise<Step> {
	return Promise.resolve(value === undefined ? { done: true } : { done: true, value });
}

// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/readable.c%2B%2B#L564-L578
function nextStep(state: IteratorState): Promise<{ value: unknown } | undefined> {
	const reader = state.reader;
	if (reader === undefined) return Promise.resolve(undefined);
	const { read, releaseLock } = readerMethods();
	const result: unknown = Reflect.apply(read, reader, []);
	return Promise.resolve(result).then((value: unknown) => {
		if (typeof value !== "object" || value === null || Reflect.get(value, "done") === true) {
			Reflect.apply(releaseLock, reader, []);
			return undefined;
		}
		return { value: Reflect.get(value, "value") };
	});
}

// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/readable.c%2B%2B#L580-L603
function returnStep(state: IteratorState, value: unknown): Promise<void> {
	const reader = state.reader;
	if (reader === undefined) return Promise.resolve();
	const { cancel, releaseLock } = readerMethods();
	state.reader = undefined;
	if (!state.preventCancel) {
		const canceled = Promise.resolve(Reflect.apply(cancel, reader, [value]));
		Reflect.apply(releaseLock, reader, []);
		const result = canceled.then(() => {});
		result.catch(() => {});
		return result;
	}
	Reflect.apply(releaseLock, reader, []);
	return Promise.resolve();
}

function iteratorNext(this: unknown): Promise<Step> {
	const state = stateOf(this);
	if (state.finished || state.returning) return done();
	const callNext = (): Promise<Step> => {
		if (state.finished) return done();
		const promise = nextStep(state);
		pushCurrent(state, settled(promise));
		return promise.then((result): Step => {
			if (result !== undefined) return { done: false, value: result.value };
			state.finished = true;
			return { done: true };
		});
	};
	const current = state.pending.at(-1);
	if (current === undefined) return callNext();
	const promise = settled(current).then(callNext);
	pushCurrent(state, settled(promise));
	return promise;
}

function iteratorReturn(this: unknown, value?: unknown): Promise<Step> {
	const state = stateOf(this);
	if (state.finished || state.returning) return done(value);
	state.returning = true;
	const callReturn = (): Promise<Step> => {
		if (state.finished) return done(value);
		return returnStep(state, value).then((): Step => {
			state.finished = true;
			return value === undefined ? { done: true } : { done: true, value };
		});
	};
	const current = state.pending.at(-1);
	return current === undefined ? callReturn() : settled(current).then(callReturn);
}

const asyncIteratorPrototype: object = Object.getPrototypeOf(
	Object.getPrototypeOf(async function* () {}.prototype),
);

const ReadableStreamAsyncIterator = function ReadableStreamAsyncIterator(): never {
	throw new TypeError("Illegal constructor");
};
const iteratorPrototype: object = Object.create(asyncIteratorPrototype, {
	constructor: { configurable: true, enumerable: false, value: ReadableStreamAsyncIterator, writable: true },
	next: { configurable: true, enumerable: true, value: iteratorNext, writable: true },
	return: { configurable: true, enumerable: true, value: iteratorReturn, writable: true },
	[Symbol.toStringTag]: {
		configurable: true,
		enumerable: false,
		value: "ReadableStreamAsyncIterator",
		writable: true,
	},
});
Object.defineProperty(iteratorPrototype.constructor, "prototype", { value: iteratorPrototype });
Object.defineProperty(iteratorNext, "name", { value: "next" });
Object.defineProperty(iteratorReturn, "name", { value: "return" });

// values() takes a dictionary whose only member is preventCancel.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/readable.c%2B%2B#L497-L503
function preventCancelOption(options: unknown): boolean {
	if (options === undefined || options === null) return false;
	if (typeof options !== "object" && typeof options !== "function") {
		throw new TypeError(
			"Failed to execute 'values' on 'ReadableStream': parameter 1 is not of type 'ReadableStreamValuesOptions'.",
		);
	}
	return Boolean(Reflect.get(options, "preventCancel"));
}

function createIterator(stream: unknown, options: unknown): object {
	const preventCancel = preventCancelOption(options);
	const reader: unknown = Reflect.apply(readerMethods().getReader, stream, []);
	if (typeof reader !== "object" || reader === null) throw new TypeError("Illegal invocation");
	const iterator: object = Object.create(iteratorPrototype);
	states.set(iterator, { reader, preventCancel, finished: false, returning: false, pending: [] });
	return iterator;
}

/**
 * Installs workerd's iterator as ReadableStream's values() and, as a separate
 * function, its @@asyncIterator.
 */
export function installStreamIterator(prototype: object): void {
	const getReader = prototypeMethod("ReadableStream", "getReader");
	const read = prototypeMethod("ReadableStreamDefaultReader", "read");
	const cancel = prototypeMethod("ReadableStreamDefaultReader", "cancel");
	const releaseLock = prototypeMethod("ReadableStreamDefaultReader", "releaseLock");
	// The agentOS VM does not expose the reader classes; its streams keep their own iterator there.
	if (getReader === undefined || read === undefined || cancel === undefined || releaseLock === undefined) {
		return;
	}
	methods = { getReader, read, cancel, releaseLock };
	Object.defineProperty(prototype, "values", {
		configurable: true,
		enumerable: true,
		writable: true,
		value: function values(this: unknown, options?: unknown): object {
			return createIterator(this, options);
		},
	});
	Object.defineProperty(prototype, Symbol.asyncIterator, {
		configurable: true,
		enumerable: false,
		writable: true,
		value: function values(this: unknown, options?: unknown): object {
			return createIterator(this, options);
		},
	});
}
