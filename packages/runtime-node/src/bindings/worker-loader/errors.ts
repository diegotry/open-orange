// agentOS's typed, retryable refusals of a new VM or process: its request queue is full or a request
// waited past its deadline, or its live VM or executor limit is reached. Each clears when load drops.
// agentOS puts the code in the error's message, as `sidecar rejected request <n>: <code>: ...`.
const agentOsLimitCodes = [
	"ERR_AGENTOS_COORDINATOR_LIMIT",
	"ERR_AGENTOS_REQUEST_QUEUE_LIMIT",
	"ERR_AGENTOS_REQUEST_QUEUE_TIMEOUT",
	"ERR_AGENTOS_VM_EXECUTOR_LIMIT",
] as const;

// Why a dynamic Worker was refused for now: OpenOrange's own limit of running dynamic Workers, or
// the agentOS limit that refused its VM or process.
export type WorkerLoaderLimitCode = "max_workers" | (typeof agentOsLimitCodes)[number];

// The agentOS limit code in `text`, if any.
export function agentOsLimitCode(text: string): (typeof agentOsLimitCodes)[number] | undefined {
	return agentOsLimitCodes.find((code) => text.includes(code));
}

// A Worker Loader limit was reached. The message names the limit, and the setting that raises it
// when OpenOrange has one.
//
// A refusal that a retry can clear has a `code` and `retryable: true`, and the runtime answers it
// with 503 and Retry-After when the Worker does not catch it. Other limits, such as a `vmLimits`
// member above its cap, have neither.
export class WorkerLoaderLimitError extends RangeError {
	readonly code: WorkerLoaderLimitCode | undefined;
	readonly retryable: boolean;

	constructor(message: string, code?: WorkerLoaderLimitCode, options?: ErrorOptions) {
		super(message, options);
		this.name = "WorkerLoaderLimitError";
		this.code = code;
		this.retryable = code !== undefined;
	}
}
