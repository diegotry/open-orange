import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseEnv } from "node:util";

import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { createTheme } from "../cli/theme.js";
import { runCustomBuild } from "../commands/dev.js";
import {
	type EnvironmentChange,
	maxClusterSecrets,
	mergePoolEnvironment,
	readEnvironmentChange,
	samePoolEnvironment,
} from "../commands/deploy-environment.js";
import { type CloudAuth, Credentials } from "../services/credentials.js";
import { attempt, CredentialsError, DeployError, UsageError } from "../services/errors.js";
import { ImageBuilder } from "../services/image-builder.js";
import { Output } from "../services/output.js";
import { RivetCloud, type RivetBuild, type RivetCloudClient, type RivetPool, type RivetRegion, type RunnerEnvValue } from "../services/rivet-cloud.js";
import { WorkerConfig } from "../services/worker-config.js";
import { type BuildContext, imagePort, isInside, isLocalSecretsFile, writeBuildContext } from "./build-context.js";
import type { DeployedResult, DeployResult, DryRunResult } from "./events.js";

export type { DeployedResult, DeployEvent, DeployResult, DryRunResult } from "./events.js";

/** What to deploy and where. Each field is the `orange deploy` flag of the same name. */
export interface DeployOptions {
	// The Wrangler configuration file. Default: the one in the current directory.
	readonly configPath?: string | undefined;
	// The Wrangler environment, as `-e`. Not a variable.
	readonly environment?: string | undefined;
	readonly cluster?: string | undefined;
	readonly org?: string | undefined;
	// Default: the cluster's only region.
	readonly region?: string | undefined;
	// Default: `default`.
	readonly pool?: string | undefined;
	// A Rivet Cloud API token. Default: RIVET_CLOUD_TOKEN, then the `orange login` session.
	readonly token?: string | undefined;
	readonly cloudApi?: string | undefined;
	// Roll out this ready build. Builds and uploads nothing.
	readonly build?: string | undefined;
	readonly image?: string | undefined;
	readonly tag?: string | undefined;
	readonly machineType?: string | undefined;
	readonly nodeCount?: number | undefined;
	// `NAME:value`, as `--var`.
	readonly vars?: readonly string[] | undefined;
	// `KEY` or `KEY=SECRET_NAME`, as `--secret`.
	readonly secrets?: readonly string[] | undefined;
	readonly secretsFiles?: readonly string[] | undefined;
	// Where the Dockerfile and build context go. Default: `.open-orange/deploy` in the project.
	readonly outdir?: string | undefined;
	// Write the build context and return the plan. Calls no API and needs no Docker.
	readonly dryRun?: boolean | undefined;
}

export type DeployServices = Credentials | ImageBuilder | Output | RivetCloud | WorkerConfig;

const defaultPool = "default";
// The Cloud API refuses a larger `docker image save` tarball.
const maxImageBytes = 5 * 1024 ** 3;
const pollInterval = "2 seconds";
// Preparing a build usually takes 3 to 5 minutes.
const buildTimeoutMinutes = 20;
const rolloutTimeoutMinutes = 20;

// Docker reference grammar for a repository path and a tag.
// https://github.com/distribution/reference/blob/v0.6.0/regexp.go
const imagePattern = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/;
const tagPattern = /^[\w][\w.-]{0,127}$/;

const refused = (message: string): DeployError => new DeployError({ message, reportable: false });

interface DeployTarget {
	apiUrl: string;
	auth: CloudAuth | undefined;
	cluster: string | undefined;
	machineType?: string;
	nodeCount?: number;
	pool: string;
	region?: string;
	organization?: string;
}

/**
 * Builds an image that runs `orange serve`, uploads it to a Rivet cluster, and rolls a runner pool
 * out to it through the Rivet Cloud API. Reports each stage on `Output`, and ends with the result.
 */
export const deploy = Effect.fn("Deploy.run")(function* (options: DeployOptions) {
	const output = yield* Output;
	// Other deploy CLIs set a variable with `--env KEY=VAL`, so a user may pass one here.
	if (options.environment?.includes("=") === true) {
		return yield* new UsageError({ message: "-e, --env selects a Wrangler environment, not a variable. Set a variable with --var NAME:value." });
	}
	const existingBuild = options.build;
	if (existingBuild !== undefined) {
		const conflicting = (["outdir", "image", "tag"] as const).filter((flag) => options[flag] !== undefined);
		if (conflicting.length > 0) {
			return yield* new UsageError({
				message: `--build rolls out an existing build, so it takes no ${conflicting.map((flag) => `--${flag}`).join(" or ")}. Pass only one of them.`,
			});
		}
	}
	const { nodeCount } = options;
	if (nodeCount !== undefined && (!Number.isInteger(nodeCount) || nodeCount < 1)) {
		return yield* new UsageError({ message: `--node-count must be a whole number of at least 1, not ${nodeCount}` });
	}
	const { organization, ...resolved } = yield* (yield* Credentials).resolve({
		cloudApi: options.cloudApi,
		cluster: options.cluster,
		org: options.org,
		token: options.token,
	});
	const target: DeployTarget = {
		...resolved,
		...(options.machineType === undefined ? {} : { machineType: options.machineType }),
		...(nodeCount === undefined ? {} : { nodeCount }),
		pool: options.pool ?? defaultPool,
		...(organization === undefined ? {} : { organization }),
		...(options.region === undefined ? {} : { region: options.region }),
	};
	const dryRun = options.dryRun === true;
	if (!dryRun) yield* requireCredentials(target);

	const config = yield* (yield* WorkerConfig).load({
		deployed: true,
		...(options.configPath === undefined ? {} : { configPath: options.configPath }),
		...(options.environment === undefined ? {} : { environment: options.environment }),
	});
	if (config.assets !== undefined && !isInside(config.projectRoot, config.assets.directory)) {
		return yield* refused(`orange deploy copies the project directory only, so assets must be inside it: ${config.assets.directory}`);
	}
	const image = options.image ?? (config.workerName ?? "orange-worker").toLowerCase();
	if (!imagePattern.test(image)) {
		const message = `${options.image === undefined ? "The Worker name" : "--image"} ${JSON.stringify(image)} is not a valid image name. Pass --image with lowercase letters, digits, and . _ - separators.`;
		return yield* options.image === undefined ? refused(message) : new UsageError({ message });
	}
	const tag = options.tag ?? utcTimestamp(new Date());
	if (!tagPattern.test(tag)) {
		return yield* new UsageError({ message: `--tag ${JSON.stringify(tag)} is not a valid image tag. Use letters, digits, _ . and -, up to 128 characters.` });
	}
	const reference = `${image}:${tag}`;
	const flags = { secrets: options.secrets ?? [], secretsFiles: options.secretsFiles ?? [], vars: options.vars ?? [] };
	const otherBindings = new Set(
		config.bindings.filter((binding) => binding.type !== "plain_text" && binding.type !== "json").map((binding) => binding.binding),
	);
	const change = yield* attempt(() => readEnvironmentChange(flags, otherBindings), refused);
	for (const message of yield* attempt(() => undeployedSecretWarnings(config.projectRoot, change), refused)) {
		yield* output.emit({ message, type: "warning" });
	}

	const writeBuild = Effect.gen(function* () {
		const warnings: string[] = [];
		const build = yield* attempt(async () => {
			// As `wrangler deploy` does. Its output must not mix with this command's own lines on stdout.
			if (config.build !== undefined) await runCustomBuild(config.build, process.stderr, createTheme(process.stderr));
			return await writeBuildContext(
				config.projectRoot,
				options.outdir === undefined ? join(config.projectRoot, ".open-orange", "deploy") : resolve(options.outdir),
				{
					...(config.configPath === undefined ? {} : { configPath: relative(config.projectRoot, config.configPath) }),
					...(options.environment === undefined ? {} : { environment: options.environment }),
					...(config.build === undefined ? {} : { builtOnHost: true }),
				},
				{
					...(config.additionalModuleSearch === undefined ? {} : { additionalModules: config.additionalModuleSearch }),
					configPath: config.configPath,
					entrypoint: config.entrypoint,
					moduleRules: config.moduleRules,
					preserveFileNames: config.preserveFileNames,
					usesWorkerLoader: config.bindings.some((binding) => binding.type === "worker_loader"),
					warn: (message) => warnings.push(message),
				},
				// A secrets file can sit in the project, and its values never enter the image.
				new Set(flags.secretsFiles.map((path) => resolve(path))),
			);
		}, refused);
		for (const message of warnings) yield* output.emit({ message, type: "warning" });
		return build;
	});

	if (dryRun) {
		const build = existingBuild === undefined ? yield* writeBuild : undefined;
		const result = dryRunResult({ build, change, existingBuild, otherBindings, reference, target });
		yield* output.emit(result);
		return result satisfies DeployResult;
	}

	const { auth, cluster } = yield* requireCredentials(target);
	const cloud = (yield* RivetCloud).connect({
		apiUrl: target.apiUrl,
		cluster,
		...(target.organization === undefined ? {} : { organization: target.organization }),
		token: (force) => auth.token(force),
	});
	// Reading the regions checks the token and the cluster before anything is built.
	const region = yield* resolveRegion(yield* cloud.listRegions(), cluster, target.region);
	yield* output.emit({ cluster, image, pool: target.pool, region: region.region, type: "start" });
	// Checked before the build, so a missing secret or a full cluster refuses in seconds.
	if (change !== undefined) yield* checkSecrets(cloud, cluster, change);
	// After the reads that check the token, the cluster, and the secrets, and before anything is
	// built, registered, or uploaded.
	if (existingBuild === undefined) yield* (yield* ImageBuilder).preflight();

	let buildId: string;
	// The image of the build that rolls out. Rivet Cloud may not name the image of an existing build.
	let deployedReference: string | undefined = reference;
	if (existingBuild === undefined) {
		buildId = yield* buildAndUpload(cloud, yield* writeBuild, reference);
	} else {
		const build = yield* cloud.getBuild(existingBuild);
		if (build.status !== "ready") return yield* buildNotReady(build, cluster);
		buildId = build.build_id;
		deployedReference = build.image ?? undefined;
	}

	const previous = yield* cloud.getPool(region.region, target.pool);
	const next = yield* attempt(() => mergePoolEnvironment(previous?.env, change, otherBindings), refused);
	// Without a change the pool keeps its `env`, and with it any versions a rollback pinned.
	const sendEnvironment = !samePoolEnvironment(previous?.env, next.env);
	for (const name of next.shadowed) {
		yield* output.emit({ message: `The pool sets ${name}, which is a binding in the Wrangler configuration, so the Worker keeps the binding.`, type: "warning" });
	}
	// A secret's new value rolls every pool that names it, as `rivet cluster secret set` does, so
	// this waits until the build is ready and the pool rolls to it next.
	let secretChanged = false;
	for (const [secret, value] of change?.uploads ?? []) {
		const result = yield* cloud.rolloutSecret(secret, value);
		secretChanged ||= result.changed;
		yield* output.emit({ changed: result.changed, name: secret, type: "secret", version: result.latest_version });
	}
	if (sendEnvironment && next.unpinned.length > 0) yield* output.emit({ names: next.unpinned, type: "unpin" });
	yield* output.emit({ buildId, created: previous === undefined, pool: target.pool, type: "rollout" });
	yield* cloud.putPool(region.region, target.pool, {
		build_id: buildId,
		// A rollout changes the build and the environment only, so the pool keeps who may reach it.
		cidr_allowlist: previous?.cidr_allowlist ?? [],
		...(sendEnvironment ? { env: next.env } : {}),
		...(target.machineType === undefined ? {} : { machine_type: target.machineType }),
		...(target.nodeCount === undefined ? {} : { node_count: target.nodeCount }),
	});
	// Only a build the pool ran as `ready` is safe to roll back to.
	const lastReadyBuild = previous?.status.state === "ready" ? (previous.build_id ?? undefined) : undefined;
	// With nothing to roll, the pool's status from before the PUT already describes this build.
	const unchanged =
		previous?.build_id === buildId && !sendEnvironment && !secretChanged && target.machineType === undefined && target.nodeCount === undefined;
	const pool = yield* waitForRollout(cloud, region.region, target.pool, buildId, unchanged ? undefined : previous, () =>
		rollbackHint(cluster, region.region, target.pool, lastReadyBuild, buildId),
	);
	const result: DeployedResult = {
		buildId,
		cluster,
		pool: target.pool,
		...(deployedReference === undefined ? {} : { reference: deployedReference }),
		region: region.region,
		type: "deployed",
		url: pool.endpoints.public ?? region.endpoints.public,
	};
	yield* output.emit(result);
	return result satisfies DeployResult;
});

function requireCredentials(target: DeployTarget): Effect.Effect<{ auth: CloudAuth; cluster: string }, CredentialsError> {
	if (target.cluster === undefined) {
		return Effect.fail(
			new CredentialsError({ message: "orange deploy needs a cluster. Pass --cluster <name>, set RIVET_CLUSTER, or run `orange link --cluster <name>`." }),
		);
	}
	if (target.auth === undefined) {
		return Effect.fail(
			new CredentialsError({ message: "orange deploy needs Rivet Cloud credentials. Run `orange login`, or set RIVET_CLOUD_TOKEN or pass --token for CI." }),
		);
	}
	return Effect.succeed({ auth: target.auth, cluster: target.cluster });
}

// As `rivet deploy` does, a `--secret` must name a secret the cluster holds. Uploads must fit its cap.
const checkSecrets = Effect.fn("Deploy.checkSecrets")(function* (cloud: RivetCloudClient, cluster: string, change: EnvironmentChange) {
	const existing = new Set(yield* cloud.listSecrets());
	const missing = [...change.secrets].filter(([, secret]) => !existing.has(secret) && !change.uploads.has(secret));
	const [first] = missing;
	if (first !== undefined) {
		const [name, secret] = first;
		return yield* refused(
			`Cluster ${cluster} has no secret ${secret} for ${name}. Set it with \`rivet cluster secret set ${secret}\`, or pass it in --secrets-file. Nothing was deployed.`,
		);
	}
	const added = [...change.uploads.keys()].filter((secret) => !existing.has(secret)).length;
	if (existing.size + added > maxClusterSecrets) {
		return yield* refused(
			`Cluster ${cluster} holds ${existing.size} secrets, this deploy adds ${added}, and a cluster holds at most ${maxClusterSecrets}. Delete unused secrets with \`rivet cluster secret delete\`. Nothing was deployed.`,
		);
	}
});

function resolveRegion(regions: readonly RivetRegion[], cluster: string, requested: string | undefined): Effect.Effect<RivetRegion, DeployError> {
	const names = regions.map((region) => region.region).join(", ");
	if (requested !== undefined) {
		const region = regions.find((candidate) => candidate.region === requested);
		return region === undefined ? Effect.fail(refused(`Cluster ${cluster} has no region ${requested}. Its regions: ${names || "none"}.`)) : Effect.succeed(region);
	}
	const [only, ...others] = regions;
	if (only === undefined) return Effect.fail(refused(`Cluster ${cluster} has no regions. Enable a region on the cluster, then deploy again.`));
	if (others.length > 0) return Effect.fail(refused(`Cluster ${cluster} has several regions: ${names}. Pass --region <region>.`));
	return Effect.succeed(only);
}

// Builds the image, uploads its `docker image save` tarball, and waits until Rivet Cloud has
// prepared it. Returns the ready build's ID.
const buildAndUpload = Effect.fn("Deploy.buildAndUpload")(function* (cloud: RivetCloudClient, build: BuildContext, reference: string) {
	const output = yield* Output;
	const images = yield* ImageBuilder;
	yield* output.emit({ reference, type: "image_build" });
	yield* images.build({ ...build, reference });
	const temporary = yield* Effect.acquireRelease(
		attempt(() => mkdtemp(join(tmpdir(), "open-orange-deploy-")), refused),
		(directory) => Effect.promise(() => rm(directory, { force: true, recursive: true })),
	);
	const tarball = join(temporary, "image.tar");
	yield* images.save(reference, tarball);
	const { size } = yield* attempt(() => stat(tarball), refused);
	if (size > maxImageBytes) {
		return yield* refused(`The image is ${formatBytes(size)}, and Rivet clusters take images up to 5 GiB. Make the image smaller.`);
	}
	const md5 = yield* attempt(() => md5Base64(tarball), refused);
	const created = yield* cloud.createBuild({ content_length: size, content_md5: md5, image: reference });
	yield* output.emit({ buildId: created.build_id, bytes: size, type: "upload" });
	yield* upload(cloud, created.upload_url, tarball, size, md5);
	yield* cloud.completeBuild(created.build_id);
	yield* output.emit({ buildId: created.build_id, type: "prepare" });
	yield* waitForBuild(cloud, created.build_id);
	yield* output.emit({ buildId: created.build_id, type: "build_ready" });
	return created.build_id;
}, Effect.scoped);

const upload = Effect.fn("Deploy.upload")(function* (cloud: RivetCloudClient, uploadUrl: string, tarball: string, size: number, md5: string) {
	const output = yield* Output;
	output.progress(`Uploading ${formatBytes(0)} of ${formatBytes(size)}…`);
	let drawnAt = 0;
	yield* cloud
		.upload(uploadUrl, tarball, size, md5, {
			// Called from the file stream, outside the fiber. `Output.progress` is synchronous for this.
			progress(sent, elapsedMs) {
				const now = Date.now();
				if (now - drawnAt < 250 && sent < size) return;
				drawnAt = now;
				const rate = elapsedMs > 0 ? `, ${formatBytes((sent * 1000) / elapsedMs)}/s` : "";
				output.progress(`Uploading ${formatBytes(sent)} of ${formatBytes(size)}${rate}…`);
			},
			retry: (reason, attempt, waitMs) => output.emit({ attempt, reason, type: "upload_retry", waitMs }),
		})
		.pipe(Effect.ensuring(Effect.sync(() => output.progress(undefined))));
});

const terminalBuildStatuses = new Set(["deleting", "expired", "failed", "ready"]);

const waitForBuild = Effect.fn("Deploy.waitForBuild")(function* (cloud: RivetCloudClient, buildId: string) {
	const output = yield* Output;
	let last: RivetBuild | undefined;
	output.progress(`Preparing build ${buildId}…`);
	yield* cloud.getBuild(buildId).pipe(
		Effect.tap((build) =>
			Effect.sync(() => {
				last = build;
				if (!terminalBuildStatuses.has(build.status)) output.progress(`Preparing build ${buildId} (${build.status})…`);
			}),
		),
		Effect.repeat({ schedule: Schedule.spaced(pollInterval), until: (build) => terminalBuildStatuses.has(build.status) }),
		Effect.timeoutOrElse({
			duration: `${buildTimeoutMinutes} minutes`,
			orElse: () =>
				Effect.fail(
					new DeployError({
						message: `Build ${buildId} is still ${last?.status ?? "preparing"} after ${buildTimeoutMinutes} minutes. Rivet Cloud may still prepare it. Roll it out later with --build ${buildId}.`,
						reportable: true,
					}),
				),
		}),
		Effect.ensuring(Effect.sync(() => output.progress(undefined))),
	);
	if (last !== undefined && last.status !== "ready") return yield* buildNotReady(last, undefined);
});

function buildNotReady(build: RivetBuild, cluster: string | undefined): DeployError {
	const failure = build.failure;
	if (build.status === "failed" && failure !== null) {
		if (failure.fault !== "user") {
			return new DeployError({
				message: `Build ${build.build_id} failed with ${failure.code}: ${sentence(failure.message)} This is a Rivet Cloud fault. Deploy again, or contact Rivet support with build ID ${build.build_id}.`,
				reportable: true,
			});
		}
		return refused(`Build ${build.build_id} failed with ${failure.code}: ${sentence(failure.message)} Fix the image and deploy again.`);
	}
	if (build.status === "expired") return refused(`Build ${build.build_id} expired before its upload completed. Deploy again.`);
	const where = cluster === undefined ? "" : ` on cluster ${cluster}`;
	return refused(`Build ${build.build_id}${where} is ${build.status}, and only a ready build can be rolled out. Wait until it is ready, then deploy it again.`);
}

// A read that still returns the status from before the PUT matches it exactly.
function sameStatus(a: RivetPool["status"], b: RivetPool["status"]): boolean {
	return a.state === b.state && a.state_since === b.state_since && JSON.stringify(a.replicas) === JSON.stringify(b.replicas);
}

// Waits as `rivet deploy` does (engine/packages/cli/src/commands/deploy/cluster.rs). Rivet Cloud
// can still return the status from before the PUT, so a status counts only once the pool was seen
// rolling or its status changed. Only Rivet Cloud's own values are compared, never the local clock.
const waitForRollout = Effect.fn("Deploy.waitForRollout")(function* (
	cloud: RivetCloudClient,
	region: string,
	poolName: string,
	buildId: string,
	// The pool before the PUT, or undefined when its status cannot be stale.
	before: RivetPool | undefined,
	hint: () => string,
) {
	const output = yield* Output;
	let rolling = false;
	let last: RivetPool | undefined;
	let rolledOut: RivetPool | undefined;
	output.progress(`Waiting for pool ${poolName} to roll out…`);
	const check = Effect.gen(function* () {
		const pool = yield* cloud.getPool(region, poolName);
		if (pool === undefined) {
			return yield* new DeployError({ message: `Pool ${poolName} in region ${region} disappeared during the rollout.`, reportable: true });
		}
		last = pool;
		if (pool.build_id !== buildId) {
			return yield* refused(`Pool ${poolName} in region ${region} moved to build ${pool.build_id ?? "none"} during the rollout, so this deploy stopped.`);
		}
		const { replicas, state } = pool.status;
		if (state !== "ready" && state !== "degraded" && state !== "down") rolling = true;
		const current = before === undefined || rolling || !sameStatus(pool.status, before.status);
		if (current && state === "ready" && replicas !== null && replicas.updated >= replicas.desired && replicas.ready >= replicas.desired) {
			rolledOut = pool;
			return;
		}
		// As in `rivet deploy`, a pool that is degraded or down only fails the deploy when the user must act.
		if (current && (state === "degraded" || state === "down") && pool.status.action_needed !== false) {
			const fault = pool.status.fault === null ? "" : ` (${pool.status.fault} fault)`;
			return yield* new DeployError({
				message: `Pool ${poolName} in region ${region} is ${state}${fault}: ${sentence(pool.status.message ?? "Rivet Cloud gave no reason")}${hint()}`,
				// A Worker that crashes on start is the user's to fix, not a bug in Orange.
				reportable: pool.status.fault !== "user",
			});
		}
		output.progress(`Waiting for pool ${poolName} to roll out (${state}${replicas === null ? "" : `, ${replicas.updated}/${replicas.desired} nodes updated`})…`);
	});
	yield* check.pipe(
		Effect.repeat({ schedule: Schedule.spaced(pollInterval), while: () => rolledOut === undefined }),
		Effect.timeoutOrElse({
			duration: `${rolloutTimeoutMinutes} minutes`,
			orElse: () => {
				const replicas = last?.status.replicas ?? null;
				const progress = replicas === null ? "" : ` with ${replicas.updated} of ${replicas.desired} nodes updated`;
				return Effect.fail(
					new DeployError({
						message: `Pool ${poolName} is still ${last?.status.state ?? "rolling out"}${progress} after ${rolloutTimeoutMinutes} minutes. The rollout continues on Rivet Cloud.${hint()}`,
						reportable: true,
					}),
				);
			},
		}),
		Effect.ensuring(Effect.sync(() => output.progress(undefined))),
	);
	if (rolledOut === undefined) return yield* Effect.die(new Error(`Pool ${poolName} stopped polling before it rolled out`));
	return rolledOut;
});

function rollbackHint(cluster: string, region: string, pool: string, previous: string | undefined, current: string): string {
	if (previous === undefined || previous === current) return "";
	return `\nRoll back with: orange deploy --cluster ${cluster} --region ${region} --pool ${pool} --build ${previous}`;
}

function dryRunResult(plan: {
	build: BuildContext | undefined;
	change: EnvironmentChange | undefined;
	existingBuild: string | undefined;
	otherBindings: ReadonlySet<string>;
	reference: string;
	target: DeployTarget;
}): DryRunResult {
	const { build, change, target } = plan;
	return {
		cloudApi: target.apiUrl,
		hasToken: target.auth !== undefined,
		pool: target.pool,
		type: "dry_run",
		...(target.cluster === undefined ? {} : { cluster: target.cluster }),
		...(target.region === undefined ? {} : { region: target.region }),
		...(build === undefined
			? plan.existingBuild === undefined
				? {}
				: { build: plan.existingBuild }
			: {
					context: build.contextDirectory,
					dockerfile: build.dockerfilePath,
					reference: plan.reference,
					selfHost: {
						build: ["docker", "build", "--platform", "linux/amd64", "-f", build.dockerfilePath, "-t", plan.reference, build.contextDirectory],
						run: [
							"docker",
							"run",
							"--rm",
							"-p",
							`${imagePort}:${imagePort}`,
							"-e",
							"RIVET_ENDPOINT=https://<namespace>:<token>@<engine-host>",
							...environmentFlags(mergePoolEnvironment(undefined, change, plan.otherBindings).env),
							plan.reference,
						],
					},
				}),
		...(change === undefined
			? {}
			: {
					secrets: [...change.secrets].map(([name, secret]) => ({ name, secret })),
					variables: [...change.vars.keys()],
				}),
	};
}

// The pool's environment as `docker run` flags. A bare `-e NAME` passes the shell's value, so a
// secret's value never appears in the command.
function environmentFlags(env: Readonly<Record<string, RunnerEnvValue>>): string[] {
	return Object.entries(env).flatMap(([name, value]) => ["-e", "string" in value ? `${name}=${value.string}` : name]);
}

// `.dev.vars` and `.env` hold local values, and the image leaves them out, as `wrangler deploy` does.
async function undeployedSecretWarnings(projectRoot: string, environment: EnvironmentChange | undefined): Promise<string[]> {
	const warnings: string[] = [];
	for (const name of (await readdir(projectRoot)).filter(isLocalSecretsFile).sort()) {
		const keys = Object.keys(parseEnv(await readFile(join(projectRoot, name), "utf8"))).filter(
			(key) => environment === undefined || (!environment.secrets.has(key) && !environment.vars.has(key)),
		);
		if (keys.length === 0) continue;
		warnings.push(
			environment === undefined
				? `${name} sets ${keys.join(", ")}, which the image leaves out. The pool keeps the secrets it has. To send these, pass --secrets-file ${name}.`
				: `${name} sets ${keys.join(", ")}, which the image leaves out and this deploy does not send. To send them, pass --secrets-file ${name}.`,
		);
	}
	return warnings;
}

async function md5Base64(path: string): Promise<string> {
	const hash = createHash("md5");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("base64");
}

function sentence(text: string): string {
	return /[.!?]$/.test(text) ? text : `${text}.`;
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
	if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
	return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

// Such as 20261028-213000, in UTC.
function utcTimestamp(date: Date): string {
	const iso = date.toISOString();
	return `${iso.slice(0, 10).replaceAll("-", "")}-${iso.slice(11, 19).replaceAll(":", "")}`;
}
