import { parseArgs } from "node:util";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { runCommand } from "../cli/run-command.js";
import { createTheme, type Theme } from "../cli/theme.js";
import { deploy, type DeployOptions, formatBytes } from "../deploy/deploy.js";
import { credentialsLayer } from "../services/credentials.js";
import { UsageError } from "../services/errors.js";
import { dockerImageBuilderLayer } from "../services/image-builder.js";
import { type HumanLine, humanOutputLayer, jsonOutputLayer, type OutputEvent, type OutputIo } from "../services/output.js";
import { rivetCloudLayer } from "../services/rivet-cloud.js";
import { wranglerConfigLayer } from "../services/worker-config.js";

export { renderDeployHelp } from "./deploy-help.js";

const deployOptions = {
	build: { type: "string" },
	"cloud-api": { type: "string" },
	cluster: { type: "string" },
	config: { multiple: true, short: "c", type: "string" },
	"dry-run": { type: "boolean" },
	env: { short: "e", type: "string" },
	image: { type: "string" },
	json: { type: "boolean" },
	"machine-type": { type: "string" },
	"node-count": { type: "string" },
	org: { type: "string" },
	outdir: { type: "string" },
	pool: { type: "string" },
	region: { type: "string" },
	secret: { multiple: true, type: "string" },
	"secrets-file": { multiple: true, type: "string" },
	tag: { type: "string" },
	token: { type: "string" },
	var: { multiple: true, type: "string" },
} as const;

/** The services a deploy runs on: the Rivet Cloud API, Docker on PATH, and the Wrangler configuration. */
export const deployLiveLayer = Layer.mergeAll(credentialsLayer, rivetCloudLayer, wranglerConfigLayer, dockerImageBuilderLayer);

function parseDeployArguments(args: readonly string[]): Effect.Effect<DeployOptions, UsageError> {
	return Effect.gen(function* () {
		const parsed = yield* Effect.try({
			catch: (error) => new UsageError({ message: error instanceof Error ? error.message : String(error) }),
			try: () => parseArgs({ args: args.slice(1), options: deployOptions, strict: true }),
		});
		const { values } = parsed;
		if ((values.config?.length ?? 0) > 1) {
			return yield* new UsageError({ message: "orange deploy supports one Worker for now. Pass a single --config and deploy each Worker on its own." });
		}
		const nodeCount = values["node-count"] === undefined ? undefined : Number(values["node-count"]);
		// Named as typed, so `--node-count two` is not reported as NaN.
		if (nodeCount !== undefined && (!Number.isInteger(nodeCount) || nodeCount < 1)) {
			return yield* new UsageError({ message: `--node-count must be a whole number of at least 1, not ${values["node-count"]}` });
		}
		return {
			build: values.build,
			cloudApi: values["cloud-api"],
			cluster: values.cluster,
			configPath: values.config?.[0],
			dryRun: values["dry-run"],
			environment: values.env,
			image: values.image,
			machineType: values["machine-type"],
			nodeCount,
			org: values.org,
			outdir: values.outdir,
			pool: values.pool,
			region: values.region,
			secrets: values.secret,
			secretsFiles: values["secrets-file"],
			tag: values.tag,
			token: values.token,
			vars: values.var,
		};
	});
}

/** `orange deploy`. Prints the deploy for a person, or as JSON Lines with `--json`. */
export async function runDeployCommand(args: readonly string[], io: OutputIo): Promise<number> {
	// Read before parsing, so invalid arguments are a JSON `failure` event too.
	const json = args.includes("--json");
	const output = json ? jsonOutputLayer(io) : humanOutputLayer(io, createTheme(process.stderr), renderDeployEvent(createTheme(process.stdout)));
	const program = Effect.flatMap(parseDeployArguments(args), deploy);
	return await runCommand(program, Layer.merge(deployLiveLayer, output), { usageHint: "Run orange deploy --help." });
}

// The human form of each event, as `orange deploy` has always printed it.
function renderDeployEvent(theme: Theme): (event: OutputEvent) => readonly HumanLine[] {
	const out = (...lines: string[]): HumanLine[] => lines.map((text) => ({ stream: "stdout", text }));
	const err = (text: string): HumanLine[] => [{ stream: "stderr", text }];
	const check = theme.fg("green", "✓");
	return (event) => {
		switch (event.type) {
			case "failure":
				return err(event.message);
			case "warning":
				return err(`! ${event.message}`);
			case "start":
				return out(`Deploying ${theme.bold(event.image)} to cluster ${theme.bold(event.cluster)}, region ${theme.bold(event.region)}, pool ${theme.bold(event.pool)}`);
			case "image_build":
				return out(`Building ${event.reference} for linux/amd64…`);
			case "upload":
				return out(`Uploading build ${event.buildId} (${formatBytes(event.bytes)})…`);
			case "upload_retry":
				return out(`Upload attempt ${event.attempt} failed. ${event.reason} Retrying in ${event.waitMs / 1000} s…`);
			case "prepare":
				return out(`Preparing build ${event.buildId}. This takes a few minutes…`);
			case "build_ready":
				return out(`${check} Build ${event.buildId} ready`);
			case "secret":
				return out(`${event.changed ? "Rolled out" : "Unchanged:"} secret ${event.name} (version ${event.version})`);
			case "unpin":
				return out(`Unpinning ${event.names.join(", ")}, so the pool takes their latest versions`);
			case "rollout":
				return out(`${event.created ? "Creating" : "Rolling out"} pool ${event.pool} with build ${event.buildId}…`);
			case "deployed":
				return out(
					`${check} Deployed ${event.reference ?? `build ${event.buildId}`} to pool ${event.pool} in ${event.region}`,
					`  ${"Build".padEnd(8)}${event.buildId}`,
					`  ${"URL".padEnd(8)}${theme.link(event.url)}`,
				);
			case "dry_run": {
				const row = (label: string, value: string): string => `${label.padEnd(12)}${value}`;
				const lines = [theme.bold("Dry run. Nothing was built or sent to Rivet Cloud."), ""];
				if (event.dockerfile !== undefined && event.context !== undefined && event.reference !== undefined) {
					lines.push(row("Dockerfile", event.dockerfile), row("Context", event.context), row("Image", event.reference));
				} else if (event.build !== undefined) {
					lines.push(row("Build", event.build));
				}
				lines.push(
					row("Cluster", event.cluster ?? theme.fg("yellow", "not set. Pass --cluster, set RIVET_CLUSTER, or run `orange link`.")),
					row("Region", event.region ?? "the cluster's only region"),
					row("Pool", event.pool),
					row("Cloud API", event.cloudApi),
					row("Token", event.hasToken ? "<redacted>" : theme.fg("yellow", "not set. Run `orange login`, set RIVET_CLOUD_TOKEN, or pass --token.")),
				);
				if (event.variables === undefined || event.secrets === undefined) {
					lines.push(row("Variables", "the pool keeps its variables and secrets"));
				} else {
					lines.push(
						row("Variables", event.variables.join(", ") || "none added"),
						row("Secrets", event.secrets.map(({ name, secret }) => (name === secret ? name : `${name} from ${secret}`)).join(", ") || "none added"),
					);
				}
				if (event.selfHost !== undefined) {
					const shell = (command: readonly string[]): string => `  ${command.map(shellQuote).join(" ")}`;
					lines.push("", theme.bold("Self-host"), shell(event.selfHost.build), shell(event.selfHost.run));
				}
				return out(...lines);
			}
		}
	};
}

function shellQuote(value: string): string {
	return /^[\w./:=@,+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}
