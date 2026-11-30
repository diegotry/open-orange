import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ExpectedFailure } from "../cli/issue-report.js";

// The failures a command expects. `message` is what the user reads. `reportable` marks one that may
// be a bug in Orange or Rivet Cloud, so the CLI offers an issue report for it.

/** An unknown flag or an invalid argument. Exit code 2. */
export class UsageError extends Schema.TaggedError<UsageError>()("UsageError", {
	message: Schema.String,
}) {}

/** No cluster or credentials, or credentials that cannot be read or refreshed. */
export class CredentialsError extends Schema.TaggedError<CredentialsError>()("CredentialsError", {
	message: Schema.String,
}) {}

/** The Wrangler configuration cannot be read or is invalid. */
export class WorkerConfigError extends Schema.TaggedError<WorkerConfigError>()("WorkerConfigError", {
	message: Schema.String,
	reportable: Schema.Boolean,
}) {}

/** Docker is missing, its daemon does not answer, or a Docker command failed. */
export class DockerError extends Schema.TaggedError<DockerError>()("DockerError", {
	message: Schema.String,
	reportable: Schema.Boolean,
}) {}

/** Rivet Cloud refused a request, answered with something unexpected, or could not be reached. */
export class RivetCloudError extends Schema.TaggedError<RivetCloudError>()("RivetCloudError", {
	message: Schema.String,
	reportable: Schema.Boolean,
	// The HTTP status, when Rivet Cloud or storage answered.
	status: Schema.optional(Schema.Number),
}) {}

/** The deploy itself failed, such as a build or a rollout. */
export class DeployError extends Schema.TaggedError<DeployError>()("DeployError", {
	message: Schema.String,
	reportable: Schema.Boolean,
}) {}

export type OrangeError = UsageError | CredentialsError | WorkerConfigError | DockerError | RivetCloudError | DeployError;

/** The process exit code for a typed failure: 2 for invalid arguments, 1 for the rest. */
export function exitCodeFor(error: OrangeError): 1 | 2 {
	return error._tag === "UsageError" ? 2 : 1;
}

/** Whether the CLI offers an issue report for a typed failure. */
export function isReportable(error: OrangeError): boolean {
	return "reportable" in error && error.reportable;
}

/**
 * Runs code that throws `ExpectedFailure` for a refusal, as the modules that commands share do. A
 * refusal becomes the typed error that `refused` makes; any other throw is a defect.
 */
export function attempt<A, E>(evaluate: () => A | Promise<A>, refused: (message: string) => E): Effect.Effect<A, E> {
	return Effect.tryPromise({
		catch: (cause) => cause,
		try: async () => await evaluate(),
	}).pipe(Effect.catch((cause) => (cause instanceof ExpectedFailure ? Effect.fail(refused(cause.message)) : Effect.die(cause))));
}
