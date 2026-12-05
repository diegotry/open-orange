import { AsyncLocalStorage } from "node:async_hooks";

/** The Durable Object whose code is running, as far as APIs without `ctx` need it. */
export interface RunningDurableObject {
	waitUntil(promise: Promise<unknown>): void;
}

// The Durable Object event that is running, like workerd's actor IoContext, for APIs that do not
// receive the object's ctx, such as waitUntil() from cloudflare:workers.
const currentObject = new AsyncLocalStorage<RunningDurableObject>();

export function runInDurableObject<Result>(
	object: RunningDurableObject,
	callback: () => Result,
): Result {
	return currentObject.run(object, callback);
}

/** Runs Worker code, such as a service binding callee, outside the calling object's event. */
export function runOutsideDurableObject<Result>(callback: () => Result): Result {
	return currentObject.exit(callback);
}

export function currentDurableObject(): RunningDurableObject | undefined {
	return currentObject.getStore();
}
