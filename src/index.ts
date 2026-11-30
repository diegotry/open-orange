// Open Orange as a library: build and roll out Workers on a Rivet cluster from your own tooling,
// with typed results and errors instead of CLI text. `deploy`, `build`, and `rollout` return
// Promises. `deployEffect`, `buildEffect`, and `rolloutEffect` are the same calls as Effects, for
// programs that provide their own services.

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import {
	build as buildProgram,
	type BuildOptions,
	deploy as deployProgram,
	type DeployOptions,
	type DeployServices,
	deployLiveLayer,
	rollout as rolloutProgram,
	type RolloutOptions,
} from "./deploy/deploy.js";
import type { BuildResult, DeployedResult, DeployResult } from "./deploy/events.js";
import type { Credentials } from "./services/credentials.js";
import type { OrangeError } from "./services/errors.js";
import { type DeployEventListener, eventOutputLayer, type Output } from "./services/output.js";
import type { RivetCloud } from "./services/rivet-cloud.js";
import type { WorkerConfig } from "./services/worker-config.js";

export { runOrange } from "./cli/run-orange.js";
export { deployLiveLayer };
export type { BuildOptions, DeployOptions, DeployServices, RolloutOptions, TargetOptions } from "./deploy/deploy.js";
export type { BuildResult, DeployedResult, DeployEvent, DeployResult, DryRunResult } from "./deploy/events.js";
export { CredentialsError, DeployError, DockerError, type OrangeError, RivetCloudError, UsageError, WorkerConfigError } from "./services/errors.js";
export { Credentials } from "./services/credentials.js";
export { ImageBuilder, type ImageBuilderShape } from "./services/image-builder.js";
export { type DeployEventListener, eventOutputLayer, Output } from "./services/output.js";
export { RivetCloud } from "./services/rivet-cloud.js";
export { WorkerConfig } from "./services/worker-config.js";

/** `onEvent` receives each stage, as `orange deploy --json` prints it. */
export interface EventOptions {
	readonly onEvent?: DeployEventListener | undefined;
}

/** A build and a rollout, as `orange deploy` does. Needs every service in `DeployServices`. */
export const deployEffect = (options: DeployOptions): Effect.Effect<DeployResult, OrangeError, DeployServices> => deployProgram(options);

/** A build of the Worker's image, uploaded and ready to roll out. Needs every service in `DeployServices`. */
export const buildEffect = (options: BuildOptions): Effect.Effect<BuildResult, OrangeError, DeployServices> => buildProgram(options);

/** A rollout of a ready build to a runner pool. Builds nothing, so it needs no `ImageBuilder`. */
export const rolloutEffect = (options: RolloutOptions): Effect.Effect<DeployedResult, OrangeError, Credentials | Output | RivetCloud | WorkerConfig> =>
	rolloutProgram(options);

/**
 * Deploys a Worker as `orange deploy` does, and resolves to the result. Rejects with one of the
 * exported errors, such as `RivetCloudError`, for a failure Orange expects. Docker's output goes to
 * stderr.
 */
export function deploy(options: DeployOptions & EventOptions): Promise<DeployResult> {
	const { onEvent, ...rest } = options;
	return run(deployEffect(rest), onEvent);
}

/** Builds the Worker's image and uploads it to the cluster, without a rollout. Resolves to the ready build. */
export function build(options: BuildOptions & EventOptions): Promise<BuildResult> {
	const { onEvent, ...rest } = options;
	return run(buildEffect(rest), onEvent);
}

/** Rolls a runner pool out to a ready build, such as one from `build`, and waits until it runs. */
export function rollout(options: RolloutOptions & EventOptions): Promise<DeployedResult> {
	const { onEvent, ...rest } = options;
	return run(rolloutEffect(rest), onEvent);
}

async function run<A>(program: Effect.Effect<A, OrangeError, DeployServices>, onEvent: DeployEventListener | undefined): Promise<A> {
	const exit = await Effect.runPromiseExit(program.pipe(Effect.provide(Layer.merge(deployLiveLayer, eventOutputLayer(onEvent)))));
	if (Exit.isSuccess(exit)) return exit.value;
	throw Cause.squash(exit.cause);
}
