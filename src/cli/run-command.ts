import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Layer from "effect/Layer";

import { exitCodeFor, isReportable, type OrangeError } from "../services/errors.js";
import { Output } from "../services/output.js";
import { exitWithOutcome, recordFailure } from "./issue-report.js";

/**
 * Runs a command's program and turns its end into an exit code: 0 when it succeeds, the code of its
 * typed error, 130 when it is interrupted, and 1 for a defect. A failure is the last event on
 * `Output`. Only a reportable error or a defect leaves the issue-report line to `bin.ts`. The
 * program reads the environment as it is when the command starts.
 */
export async function runCommand<A, R>(
	program: Effect.Effect<A, OrangeError, R | Output>,
	layer: Layer.Layer<R | Output>,
	options: { usageHint: string },
): Promise<number> {
	const main = Effect.gen(function* () {
		const output = yield* Output;
		const exit = yield* Effect.exit(program);
		if (Exit.isSuccess(exit)) return 0;
		output.progress(undefined);
		const failure = Cause.findErrorOption(exit.cause);
		if (failure._tag === "Some") {
			const error = failure.value;
			yield* output.emit({ ...(error._tag === "UsageError" ? { hint: options.usageHint } : {}), message: error.message, type: "failure" });
			const code = exitCodeFor(error);
			if (!isReportable(error)) return exitWithOutcome(code);
			recordFailure(error.message);
			return code;
		}
		if (Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause)) return 130;
		const defect = Cause.squash(exit.cause);
		const message = defect instanceof Error ? defect.message : String(defect);
		yield* output.emit({ message, type: "failure" });
		recordFailure(message);
		return 1;
	});
	// Effect's default provider keeps the environment of its first read for the whole process, so a
	// program that runs several commands would reuse the first command's token and cluster.
	const environment = ConfigProvider.layer(ConfigProvider.fromEnvRecord({ ...process.env }));
	return await Effect.runPromise(main.pipe(Effect.provide(layer), Effect.provide(environment)));
}
