// `cloudflare:durable-objects`. On Cloudflare, retryable() marks methods as safe to run again when
// the runtime retries a Durable Object call. Orange retries only a call that never reached the
// Rivet Engine, so it only checks the arguments, as workerd does before it marks any of them.
// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/cloudflare/durable-objects.ts#L5-L12
// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/workerd/api/workers-module.c%2B%2B#L84-L94

// Undefined unless the "experimental" compatibility flag is set, as in workerd.
export const onHibernate: undefined = undefined;

export function retryable(...methods: ((...args: never[]) => unknown)[]): void {
	for (const method of methods) {
		if (typeof method !== "function") {
			throw new TypeError("retryable() accepts only functions.");
		}
	}
}
