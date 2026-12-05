import { slotByteLength } from "./buffer-slots.js";
import { markWorkerdClass } from "./workerd-class.js";

// Local shapes so the emitted declarations do not depend on @types/node.
type SizeFunction = (chunk?: ArrayBufferView) => number;

interface StrategyInit {
	highWaterMark: number;
}

// workerd's queuing strategies take a QueuingStrategyInit dictionary whose
// only member, highWaterMark, is a double with no default, so a missing one
// is NaN. The size getters mint a new native function on every access.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/readable.h#L508-L575
function initHighWaterMark(className: string, init: unknown): number {
	if ((typeof init !== "object" || init === null) && typeof init !== "function") {
		throw new TypeError(
			`Failed to construct '${className}': constructor parameter 1 is not of type 'QueuingStrategyInit'.`,
		);
	}
	return Number(Reflect.get(init, "highWaterMark"));
}

// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/streams/readable.c%2B%2B#L649-L674
function byteLengthOf(chunk: unknown): number | undefined {
	if (chunk instanceof ArrayBuffer || chunk instanceof SharedArrayBuffer || ArrayBuffer.isView(chunk)) {
		return slotByteLength(chunk);
	}
	if ((typeof chunk !== "object" || chunk === null) && typeof chunk !== "function") return undefined;
	const byteLength: unknown = Reflect.get(chunk, "byteLength");
	return typeof byteLength === "number" ? byteLength >>> 0 : undefined;
}

// The declared size type allows undefined results through this guard; workerd
// returns undefined for chunks without a numeric byteLength.
function isSizeFunction(value: unknown): value is SizeFunction {
	return typeof value === "function";
}

// Native functions minted per access: anonymous, constructible, length 0.
function mintSize(size: (chunk: unknown) => number | undefined): SizeFunction {
	const minted: unknown = [
		function (this: unknown): number | undefined {
			return size(arguments[0]);
		},
	][0];
	if (!isSizeFunction(minted)) throw new Error("OpenOrange could not create a size function");
	return minted;
}

const countChunk = (): number => 1;

export class ByteLengthQueuingStrategy {
	readonly #highWaterMark: number;

	constructor(init: StrategyInit) {
		this.#highWaterMark = initHighWaterMark("ByteLengthQueuingStrategy", init);
	}

	get highWaterMark(): number {
		return this.#highWaterMark;
	}

	get size(): SizeFunction {
		void this.#highWaterMark;
		return mintSize(byteLengthOf);
	}
}

export class CountQueuingStrategy {
	readonly #highWaterMark: number;

	constructor(init: StrategyInit) {
		this.#highWaterMark = initHighWaterMark("CountQueuingStrategy", init);
	}

	get highWaterMark(): number {
		return this.#highWaterMark;
	}

	get size(): SizeFunction {
		void this.#highWaterMark;
		return mintSize(countChunk);
	}
}

for (const Strategy of [ByteLengthQueuingStrategy, CountQueuingStrategy]) {
	for (const name of ["highWaterMark", "size"]) {
		const descriptor = Object.getOwnPropertyDescriptor(Strategy.prototype, name);
		if (descriptor !== undefined) {
			Object.defineProperty(Strategy.prototype, name, { ...descriptor, enumerable: true });
		}
	}
	markWorkerdClass(Strategy, Strategy.name);
}
