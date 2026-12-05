import { inspect, type InspectOptionsStylized } from "node:util";

// The marks workerd's JSG puts on every runtime class prototype, for classes
// that Orange implements in TypeScript.

const internalClass = Symbol.for("cloudflare:internal-class");

// workerd's API symbol that util.inspect() reads to format a JSG resource
// type. It is not a registered symbol, so only its description is visible.
export const kResourceTypeInspect = Symbol("kResourceTypeInspect");

const noInspectProperties = Object.freeze({ __proto__: null });

/** JSG's message for a member called on a receiver of the wrong class. */
export const illegalInvocationMessage =
	"Illegal invocation: function called with incorrect `this` reference. " +
	"See https://developers.cloudflare.com/workers/observability/errors/" +
	"#illegal-invocation-errors for details.";

export function setNameAndLength(fn: Function | undefined, name: string, length: number): void {
	if (fn === undefined) return;
	Object.defineProperties(fn, {
		name: { value: name },
		length: { value: length },
	});
}

// Under set_tostring_tag (on in Orange's profile), the tag; the marker tools
// use to recognize runtime classes; and util.inspect()'s formatting hook, in
// JSG's order and with JSG's attributes.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/per_isolate/runtime-class.ts#L22-L56
export function markAsRuntimeClass(prototype: object, name: string): void {
	Object.defineProperty(prototype, Symbol.toStringTag, {
		configurable: true,
		enumerable: false,
		value: name,
		writable: true,
	});
	markAsResourceType(prototype);
}

/** The runtime-class marks without the tag, for a prototype that already has one. */
export function markAsResourceType(prototype: object): void {
	Object.defineProperties(prototype, {
		[internalClass]: {
			configurable: false,
			enumerable: false,
			value: internalClass,
			writable: false,
		},
		[kResourceTypeInspect]: {
			configurable: true,
			enumerable: false,
			value: noInspectProperties,
			writable: false,
		},
	});
}

/** Whether util.inspect() formats `value` as a JSG resource type. */
export function isRuntimeClassInstance(value: object): boolean {
	const prototype: unknown = Object.getPrototypeOf(value);
	return (
		typeof prototype === "object" &&
		prototype !== null &&
		Object.hasOwn(prototype, kResourceTypeInspect)
	);
}

// Formats an instance as workerd's util.inspect() formats a JSG resource type:
// the class name, then every non-function value its own and its runtime-class
// prototypes' properties read, skipping the constructor's static members.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/node/internal/internal_inspect.ts#L3092-L3156
export function inspectRuntimeClass(
	value: object,
	depth: number,
	options: InspectOptionsStylized,
): string {
	const constructor: unknown = Reflect.get(value, "constructor");
	const name =
		typeof constructor === "function" ? String(Reflect.get(constructor, "name")) : "Object";
	if (depth < 0) return options.stylize(`[${name}]`, "special");
	const record: Record<string, unknown> = {};
	let current: object | null = value;
	while (current !== null) {
		for (const key of Object.getOwnPropertyNames(current)) {
			const property: unknown = Reflect.get(value, key);
			if (typeof property === "function") continue;
			if (
				typeof constructor === "function" &&
				Object.prototype.propertyIsEnumerable.call(constructor, key)
			) {
				continue;
			}
			record[key] = property;
		}
		current = Object.getPrototypeOf(current);
		if (current !== null && !Object.hasOwn(current, kResourceTypeInspect)) break;
	}
	return `${name} ${inspect(record, {
		...options,
		depth: options.depth === null || options.depth === undefined ? null : depth,
	})}`;
}
