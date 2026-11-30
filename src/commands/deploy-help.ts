import type { Theme } from "../cli/theme.js";
import { defaultCloudApi } from "./cloud-api-url.js";

// Its own module, so `orange deploy --help` loads neither Effect nor the deploy.
export function renderDeployHelp(theme: Theme): string {
	const option = (flags: string, description: string): string => `  ${theme.fg("orange", flags.padEnd(26))}${description}`;
	return [
		theme.bold("open-orange deploy"),
		"",
		"Build an image that runs `orange serve` and roll it out to a runner pool on a Rivet cluster.",
		`\n${theme.bold("Options")}`,
		option("-c, --config <path>", "Wrangler configuration file. One Worker per deploy."),
		option("-e, --env <name>", "Wrangler environment from the configuration. Not a variable."),
		option("--dry-run", "Write the Dockerfile and build context and print the plan. Calls no API."),
		option("--outdir <dir>", "Write the build context here. Default .open-orange/deploy."),
		option("--json", "Print JSON Lines events on stdout, for CI. See JSON events below."),
		`\n${theme.bold("Rivet cluster")}`,
		option("--cluster <name>", "Cluster to deploy to. Default RIVET_CLUSTER, then the linked cluster."),
		option("--org <slug>", "Organization of the cluster. Default RIVET_ORG, then the linked one."),
		option("--region <region>", "Region of the pool. Default the cluster's only region."),
		option("--pool <name>", "Runner pool. Default default."),
		option("--token <token>", "Rivet Cloud API token. Default RIVET_CLOUD_TOKEN, then `orange login`."),
		option("--cloud-api <url>", `Rivet Cloud API. Default ${defaultCloudApi}.`),
		option("--build <id>", "Roll out this ready build. Builds and uploads nothing."),
		option("--image <name>", "Image name recorded on the build. Default the Worker name."),
		option("--tag <tag>", "Image tag. Default the UTC time, such as 20261028-213000."),
		option("--machine-type <type>", "Machine type of the pool's nodes, such as e2-small"),
		option("--node-count <count>", "Number of nodes in the pool"),
		`\n${theme.bold("Variables and secrets")}`,
		option("--var <NAME:value>", "Set a variable in the pool. Overrides `vars` of the same name."),
		option("--secret <KEY[=SECRET]>", "Set KEY to a cluster secret, named KEY unless SECRET is given."),
		option("--secrets-file <path>", "Roll out secrets from a JSON object or .env file, such as .dev.vars."),
		theme.dim("`vars` from the configuration ship inside the image. Local .dev.vars and .env files do not."),
		theme.dim("These flags add to the pool's variables, as `rivet deploy --env` does."),
		theme.dim("Remove one with `rivet cluster env unset`."),
		`\n${theme.bold("Self-host")}`,
		"  orange deploy --dry-run --outdir out    Write the build and print the docker commands",
		"  docker run -e RIVET_ENDPOINT=https://<namespace>:<token>@<engine-host> ...",
		`\n${theme.bold("JSON events")}`,
		`  ${theme.dim('{"type":"deployed","reference":"...","buildId":"...","cluster":"...","region":"...",')}`,
		`  ${theme.dim(' "pool":"...","url":"..."}')}`,
		`  ${theme.dim('{"type":"failure","message":"...","hint":"..."}  hint is set for invalid arguments')}`,
		theme.dim("  Events before the last: warning, start, image_build, upload, upload_retry, prepare,"),
		theme.dim("  build_ready, secret, unpin, rollout. A dry run ends with dry_run."),
		`\n${theme.bold("Exit codes")}`,
		`  ${theme.dim("0 deployed, or the dry run finished · 1 failed · 2 invalid arguments")}`,
	].join("\n");
}
