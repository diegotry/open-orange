import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import { type ClusterTarget, resolveClusterTarget } from "../commands/rivet-account.js";
import { attempt, CredentialsError } from "./errors.js";

export type { CloudAuth, ClusterTarget } from "../commands/rivet-account.js";

/** Values a caller passes, such as command-line flags. Each one wins over its variable and the link. */
export interface CredentialsFlags {
	readonly cloudApi?: string | undefined;
	/** Where the `.rivet/project.json` link is looked up, upward. Default: the current directory. */
	readonly cwd?: string | undefined;
	readonly cluster?: string | undefined;
	readonly org?: string | undefined;
	readonly token?: string | undefined;
}

export interface CredentialsShape {
	/**
	 * The cluster, organization, Cloud API, and token to act with. The token comes from the flag,
	 * then RIVET_CLOUD_TOKEN, then the `orange login` session, then `~/.rivet/credentials`. The cluster
	 * and organization come from the flag, then RIVET_CLUSTER and RIVET_ORG, then `.rivet/project.json`.
	 */
	readonly resolve: (flags: CredentialsFlags) => Effect.Effect<ClusterTarget, CredentialsError>;
}

export class Credentials extends Context.Service<Credentials, CredentialsShape>()("open-orange/Credentials") {}

const optionalString = (name: string): Config.Config<string | undefined> =>
	Config.option(Config.String(name)).pipe(Config.map(Option.getOrUndefined));

/** Reads RIVET_CLOUD_TOKEN, RIVET_CLUSTER, and RIVET_ORG from the current `ConfigProvider`. */
export const credentialsLayer: Layer.Layer<Credentials> = Layer.effect(
	Credentials,
	Effect.gen(function* () {
		const token = yield* Config.option(Config.Redacted("RIVET_CLOUD_TOKEN"));
		const cluster = yield* optionalString("RIVET_CLUSTER");
		const org = yield* optionalString("RIVET_ORG");
		const environment = { cluster, org, token: Option.getOrUndefined(Option.map(token, Redacted.value)) };
		const resolve = Effect.fn("Credentials.resolve")(function* (flags: CredentialsFlags) {
			return yield* attempt(
				() => resolveClusterTarget(flags, environment),
				(message) => new CredentialsError({ message }),
			);
		});
		return Credentials.of({ resolve });
	}).pipe(Effect.orDie),
);
