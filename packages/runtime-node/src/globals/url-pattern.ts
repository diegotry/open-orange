import { inspect } from "node:util";

import { NodeURLPattern } from "./node-web.js";
import {
	defineInspect,
	illegalInvocation,
	jsgConstructor,
	jsgPrototype,
	toUSVString,
} from "./url.js";

// URLPattern mirrors workerd's standard C++ class over Node.js's URLPattern,
// which uses the same ada parser: JSG's constructor and prototype, argument
// conversion and overloads, messages, and result objects.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/urlpattern-standard.c%2B%2B#L106-L214

type URLPatternComponentResult = URLPatternResult["protocol"];

interface URLPatternOptions {
	ignoreCase?: boolean;
}

const kInitMembers = [
	"protocol",
	"username",
	"password",
	"hostname",
	"port",
	"pathname",
	"search",
	"hash",
	"baseURL",
] as const;

function isObject(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

// JSG reads a URLPatternInit's members in declared order and converts each
// one as it reads it. The result has no prototype, so building it runs no
// Object.prototype setter.
function toInit(value: object | null): URLPatternInit {
	const init: URLPatternInit = Object.create(null);
	for (const name of kInitMembers) {
		const member: unknown = value === null ? undefined : Reflect.get(value, name);
		if (member !== undefined) init[name] = toUSVString(member);
	}
	return init;
}

// An object, null or undefined is a URLPatternInit; anything else a string.
function toInput(value: unknown): string | URLPatternInit {
	if (value === undefined || value === null || isObject(value)) {
		return toInit(value ?? null);
	}
	return toUSVString(value);
}

function toOptions(value: unknown): URLPatternOptions {
	if (value === undefined || value === null) return {};
	if (!isObject(value)) {
		throw new TypeError(
			"Failed to construct 'URLPattern': constructor parameter 3 is not of type 'URLPatternOptions'.",
		);
	}
	const ignoreCase: unknown = Reflect.get(value, "ignoreCase");
	return ignoreCase === undefined ? {} : { ignoreCase: Boolean(ignoreCase) };
}

// workerd copies an init input with every member, those absent undefined, as
// enable_fast_jsg_struct builds a struct.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/urlpattern-standard.c%2B%2B#L28-L47
function copyInit(init: URLPatternInit): URLPatternInit {
	return {
		protocol: init.protocol,
		username: init.username,
		password: init.password,
		hostname: init.hostname,
		port: init.port,
		pathname: init.pathname,
		search: init.search,
		hash: init.hash,
		baseURL: init.baseURL,
	};
}

// workerd sets each group on an ordinary object, so an Object.prototype
// setter takes it.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/urlpattern-standard.c%2B%2B#L49-L66
function copyComponent(component: URLPatternComponentResult): URLPatternComponentResult {
	const groups: Record<string, string | undefined> = {};
	for (const name in component.groups) {
		groups[name] = component.groups[name];
	}
	return { input: component.input, groups };
}

function workerdResult(
	result: URLPatternResult,
	input: string | URLPatternInit,
	baseURL: string | undefined,
): URLPatternResult {
	let inputs: (string | URLPatternInit)[];
	if (typeof input !== "string") inputs = [copyInit(input)];
	else if (baseURL === undefined) inputs = [input];
	else inputs = [input, baseURL];
	return {
		inputs,
		protocol: copyComponent(result.protocol),
		username: copyComponent(result.username),
		password: copyComponent(result.password),
		hostname: copyComponent(result.hostname),
		port: copyComponent(result.port),
		pathname: copyComponent(result.pathname),
		search: copyComponent(result.search),
		hash: copyComponent(result.hash),
	};
}

// Node.js's own accessors and methods, called on a pattern directly because
// URLPattern.prototype shadows them.
const NodePatternPrototype: object = NodeURLPattern.prototype;

function nodeMember(name: string): Function {
	const descriptor = Reflect.getOwnPropertyDescriptor(NodePatternPrototype, name);
	const member: unknown = descriptor?.get ?? descriptor?.value;
	if (typeof member !== "function") {
		// Thrown on use, not at load, so a runtime whose URLPattern lacks a member still starts.
		return () => {
			throw new Error(`OpenOrange: this runtime's URLPattern has no ${name}`);
		};
	}
	return member;
}

const nodeExec = nodeMember("exec");
const nodeTest = nodeMember("test");
const nodeHasRegExpGroups = nodeMember("hasRegExpGroups");
const nodeComponents = {
	protocol: nodeMember("protocol"),
	username: nodeMember("username"),
	password: nodeMember("password"),
	hostname: nodeMember("hostname"),
	port: nodeMember("port"),
	pathname: nodeMember("pathname"),
	search: nodeMember("search"),
	hash: nodeMember("hash"),
};

const patterns = new WeakSet<object>();
const WeakSetPrototypeHas = WeakSet.prototype.has;
const WeakSetPrototypeAdd = WeakSet.prototype.add;

function patternOf(value: unknown): object {
	if (isObject(value) && Reflect.apply(WeakSetPrototypeHas, patterns, [value])) return value;
	throw illegalInvocation();
}

function component(value: unknown, name: keyof typeof nodeComponents): string {
	return Reflect.apply(nodeComponents[name], patternOf(value), []);
}

// Typed without Node's members, which URLPatternImpl redefines as accessors.
interface PatternBaseConstructor {
	new (input: string | URLPatternInit, baseURL: string, options?: URLPatternOptions): object;
	new (input?: string | URLPatternInit, options?: URLPatternOptions): object;
}

const PatternBase: PatternBaseConstructor = NodeURLPattern;

// Each instance is a Node.js URLPattern, so structured clone refuses it as it
// does on workerd. URLPattern.prototype does not inherit Node's prototype.
// Exported so that declarations of the globals can name it.
export class URLPatternImpl extends PatternBase {
	// A second argument that is an object, null or undefined is the options,
	// and then the third is read and ignored.
	constructor(
		input?: string | URLPatternInit,
		baseURL?: string | URLPatternOptions,
		options?: URLPatternOptions,
	) {
		const patternInput = toInput(input);
		const second: unknown = baseURL;
		let base: string | undefined;
		let patternOptions: URLPatternOptions | undefined;
		if (second !== undefined) {
			if (second === null || isObject(second)) patternOptions = toOptions(second);
			else base = toUSVString(second);
		}
		if (options !== undefined) {
			const third = toOptions(options);
			patternOptions ??= third;
		}
		try {
			if (base === undefined) super(patternInput, patternOptions);
			else super(patternInput, base, patternOptions);
		} catch {
			throw new TypeError("Failed to construct URLPattern");
		}
		Reflect.apply(WeakSetPrototypeAdd, patterns, [this]);
	}

	get protocol(): string {
		return component(this, "protocol");
	}

	get username(): string {
		return component(this, "username");
	}

	get password(): string {
		return component(this, "password");
	}

	get hostname(): string {
		return component(this, "hostname");
	}

	get port(): string {
		return component(this, "port");
	}

	get pathname(): string {
		return component(this, "pathname");
	}

	get search(): string {
		return component(this, "search");
	}

	get hash(): string {
		return component(this, "hash");
	}

	get hasRegExpGroups(): boolean {
		return Reflect.apply(nodeHasRegExpGroups, patternOf(this), []);
	}

	test(input?: string | URLPatternInit, baseURL?: string): boolean {
		const pattern = patternOf(this);
		const patternInput = toInput(input);
		const base = baseURL === undefined ? undefined : toUSVString(baseURL);
		try {
			return Reflect.apply(nodeTest, pattern, base === undefined ? [patternInput] : [patternInput, base]);
		} catch {
			throw new TypeError("Failed to test URLPattern");
		}
	}

	exec(input?: string | URLPatternInit, baseURL?: string): URLPatternResult | null {
		const pattern = patternOf(this);
		const patternInput = toInput(input);
		const base = baseURL === undefined ? undefined : toUSVString(baseURL);
		let result: URLPatternResult | null;
		try {
			result = Reflect.apply(nodeExec, pattern, base === undefined ? [patternInput] : [patternInput, base]);
		} catch {
			throw new TypeError("Failed to exec URLPattern");
		}
		return result === null ? null : workerdResult(result, patternInput, base);
	}
}

Object.setPrototypeOf(URLPatternImpl.prototype, Object.prototype);

export const URLPattern = jsgConstructor(URLPatternImpl, "URLPattern");
export type URLPattern = URLPatternImpl;

jsgPrototype(URLPattern.prototype, "URLPattern");

// Gives util.inspect the class name "URLPattern" for the display object.
const URLPatternDisplay = class URLPattern {};

defineInspect(URLPattern.prototype, function (depth, options) {
	if (!Reflect.apply(WeakSetPrototypeHas, patterns, [this])) {
		return inspect(this, { ...options, customInspect: false, depth });
	}
	const display = Object.create(URLPatternDisplay.prototype);
	Object.assign(display, {
		protocol: this.protocol,
		username: this.username,
		password: this.password,
		hostname: this.hostname,
		port: this.port,
		pathname: this.pathname,
		search: this.search,
		hash: this.hash,
		hasRegExpGroups: this.hasRegExpGroups,
	});
	return inspect(display, { ...options, depth });
});
