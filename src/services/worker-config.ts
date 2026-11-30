import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
	type LoadWranglerConfigurationOptions,
	loadWranglerConfiguration,
	type ResolvedWranglerConfiguration,
} from "../config/load-wrangler.js";
import { ExpectedFailure } from "../cli/issue-report.js";
import { WorkerConfigError } from "./errors.js";

export type { ResolvedWranglerConfiguration } from "../config/load-wrangler.js";

export interface WorkerConfigShape {
	readonly load: (options: LoadWranglerConfigurationOptions) => Effect.Effect<ResolvedWranglerConfiguration, WorkerConfigError>;
}

/**
 * The Worker's resolved configuration. The live layer reads a Wrangler configuration file. Another
 * format, such as Cloudflare's `cloudflare.config.ts`, is a second layer of this service.
 */
export class WorkerConfig extends Context.Service<WorkerConfig, WorkerConfigShape>()("open-orange/WorkerConfig") {}

export const wranglerConfigLayer: Layer.Layer<WorkerConfig> = Layer.succeed(
	WorkerConfig,
	WorkerConfig.of({
		load: Effect.fn("WorkerConfig.load")(function* (options: LoadWranglerConfigurationOptions) {
			// Every failure here is about the configuration, so each one is typed. One that Orange did not
			// expect may still be a bug in Orange, so it stays reportable.
			return yield* Effect.tryPromise({
				catch: (cause) =>
					new WorkerConfigError({
						message: cause instanceof Error ? cause.message : String(cause),
						reportable: !(cause instanceof ExpectedFailure),
					}),
				try: () => loadWranglerConfiguration(options),
			});
		}),
	}),
);
