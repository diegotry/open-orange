import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { ExpectedFailure } from "../cli/issue-report.js";
import type { CredentialsError, RivetCloudError } from "../services/errors.js";
import { type CloudConnection, connectRivetCloud, type RivetCluster, type RivetRegion } from "../services/rivet-cloud.js";

export type { PoolUpdate, RivetBuild, RivetCluster, RivetPool, RivetRegion, RunnerEnvValue } from "../services/rivet-cloud.js";

// The Promise form of the `RivetCloud` client, for the commands that are not built on Effect yet
// (`orange d1 --remote` and `orange link`). A refusal throws `ExpectedFailure`, and a failure that
// may be a bug throws a plain Error, as these commands expect.

export type RivetCloudOptions = CloudConnection;

export interface RivetCloudClient {
	getCluster(): Promise<RivetCluster>;
	listRegions(): Promise<readonly RivetRegion[]>;
}

async function run<A>(effect: Effect.Effect<A, RivetCloudError | CredentialsError>): Promise<A> {
	const exit = await Effect.runPromiseExit(effect);
	if (Exit.isSuccess(exit)) return exit.value;
	const failure = Cause.findErrorOption(exit.cause);
	if (failure._tag === "None") throw Cause.squash(exit.cause);
	const error = failure.value;
	throw error._tag === "RivetCloudError" && error.reportable ? new Error(error.message) : new ExpectedFailure(error.message);
}

export function createRivetCloudClient(options: RivetCloudOptions): RivetCloudClient {
	const client = connectRivetCloud(options);
	return {
		getCluster: () => run(client.getCluster()),
		listRegions: () => run(client.listRegions()),
	};
}
