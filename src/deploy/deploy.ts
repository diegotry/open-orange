import { createHash, randomBytes } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, parse, relative, resolve } from "node:path";
import { parseEnv } from "node:util";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";

import { createTheme } from "../cli/theme.js";
import { runCustomBuild } from "../commands/dev.js";
import {
	type EnvironmentChange,
	maxClusterSecrets,
	mergePoolEnvironment,
	readEnvironmentChange,
	samePoolEnvironment,
} from "../commands/deploy-environment.js";
import { type CloudAuth, Credentials, credentialsLayer } from "../services/credentials.js";
import { attempt, CredentialsError, DeployError, UsageError, WorkerConfigError } from "../services/errors.js";
import { dockerImageBuilderLayer, ImageBuilder } from "../services/image-builder.js";
import { Output } from "../services/output.js";
import { RivetCloud, rivetCloudLayer, type RivetBuild, type RivetCloudClient, type RivetPool, type RivetRegion, type RunnerEnvValue } from "../services/rivet-cloud.js";
import { type ResolvedWranglerConfiguration, WorkerConfig, wranglerConfigLayer } from "../services/worker-config.js";
import { type BuildContext, imagePort, isInside, isLocalSecretsFile, writeBuildContext } from "./build-context.js";
import type { BuildResult, DeployedResult, DeployResult, DryRunResult } from "./events.js";

export type { BuildResult, DeployedResult, DeployEvent, DeployResult, DryRunResult } from "./events.js";

/** Which Worker, which cluster, and which credentials. `deploy`, `build`, and `rollout` all take these. */
export interface TargetOptions {
	/**
	 * The directory that relative paths and the `.rivet/project.json` link are found from. Default:
	 * the directory of `configPath` when it is set, else the current directory.
	 */
	readonly cwd?: string | undefined;
	/** The Wrangler configuration file. Default: the one in `cwd` or its parent directories. */
	readonly configPath?: string | undefined;
	/** The Wrangler environment, as `-e`. Not a variable. */
	readonly environment?: string | undefined;
	/** Default: RIVET_CLUSTER, then the cluster that `orange link` saved in `cwd`. */
	readonly cluster?: string | undefined;
	readonly org?: string | undefined;
	/** A Rivet Cloud API token. Default: RIVET_CLOUD_TOKEN, then the `orange login` session. */
	readonly token?: string | undefined;
	/** Default: `https://cloud-api.rivet.dev`. */
	readonly cloudApi?: string | undefined;
}

/** What `build` makes: an image of the Worker, uploaded to the cluster. */
export interface BuildOptions extends TargetOptions {
	/** Default: the Worker's name. */
	readonly image?: string | undefined;
	/** Default: the UTC time and 4 random hex digits, such as `20261028-213000-3f9a`. */
	readonly tag?: string | undefined;
	/**
	 * Where the Dockerfile and build context go. Default: a new directory for each call, removed after
	 * the image is saved. Two calls that run at once cannot share one.
	 */
	readonly outdir?: string | undefined;
	/** Files of secrets, as `--secrets-file`. They never enter the image. */
	readonly secretsFiles?: readonly string[] | undefined;
}

/** Where `rollout` puts a ready build, and the variables and secrets the pool gets. */
export interface RolloutOptions extends TargetOptions {
	/** The ID of a ready build, such as `build` returned. */
	readonly build: string;
	/** Default: the cluster's only region. */
	readonly region?: string | undefined;
	/** Default: `default`. */
	readonly pool?: string | undefined;
	readonly machineType?: string | undefined;
	readonly nodeCount?: number | undefined;
	/** `NAME:value`, as `--var`. */
	readonly vars?: readonly string[] | undefined;
	/** `KEY` or `KEY=SECRET_NAME`, as `--secret`. */
	readonly secrets?: readonly string[] | undefined;
	/** `.env` or JSON files whose values roll out as cluster secrets, as `--secrets-file`. */
	readonly secretsFiles?: readonly string[] | undefined;
}

/** A build and a rollout in one call. Each field is the `orange deploy` flag of the same name. */
export interface DeployOptions extends BuildOptions, Omit<RolloutOptions, "build"> {
	/** Roll out this ready build. Builds and uploads nothing. */
	readonly build?: string | undefined;
	/**
	 * Write the build context and return the plan. Calls no API and needs no Docker. Without `outdir`,
	 * the context stays in a new directory that the result names.
	 */
	readonly dryRun?: boolean | undefined;
}

export type DeployServices = Credentials | ImageBuilder | Output | RivetCloud | WorkerConfig;

/**
 * Every service a deploy runs on except `Output`: credentials from flags, the environment, and
 * `orange login`, the Rivet Cloud API, the Wrangler configuration, and Docker on PATH.
 */
export const deployLiveLayer: Layer.Layer<Credentials | ImageBuilder | RivetCloud | WorkerConfig> = Layer.mergeAll(
	credentialsLayer,
	rivetCloudLayer,
	wranglerConfigLayer,
	dockerImageBuilderLayer,
);

/**
 * Where a build context goes without `outdir`. `private` is a new directory for each call, so calls
 * that run at once never share one. The CLI uses `project`, `.open-orange/deploy` in the project.
 * @internal
 */
export type Staging = "private" | "project";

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

// What every program reads before it builds or rolls out.
interface Plan {
	readonly config: ResolvedWranglerConfiguration;
	readonly cwd: string;
	readonly image: string;
	// Configured bindings other than `vars`, such as a KV namespace. A variable cannot replace one.
	readonly otherBindings: ReadonlySet<string>;
	readonly reference: string;
	readonly tag: string;
	readonly target: DeployTarget;
}

/**
 * Builds an image that runs `orange serve`, uploads it to a Rivet cluster, and rolls a runner pool
 * out to it through the Rivet Cloud API. Reports each stage on `Output`, and ends with the result.
 * @internal
 */
export const deploy = Effect.fn("Deploy.run")(function* (options: DeployOptions, staging: Staging = "private") {
	const output = yield* Output;
	yield* rejectVariableAsEnvironment(options);
	const existingBuild = options.build;
	if (existingBuild !== undefined) {
		const conflicting = (["outdir", "image", "tag"] as const).filter((flag) => options[flag] !== undefined);
		if (conflicting.length > 0) {
			return yield* new UsageError({
				message: `--build rolls out an existing build, so it takes no ${conflicting.map((flag) => `--${flag}`).join(" or ")}. Pass only one of them.`,
			});
		}
	}
	yield* claimOutdir(options);
	const dryRun = options.dryRun === true;
	const plan = yield* prepare(options, !dryRun);
	if (existingBuild === undefined) yield* checkImage(plan, options);
	const change = yield* environmentChange(plan, options);

	if (dryRun) {
		const build = existingBuild === undefined ? yield* writeBuild(plan, options, staging, "keep") : undefined;
		const result = dryRunResult({ build, change, existingBuild, otherBindings: plan.otherBindings, reference: plan.reference, target: plan.target });
		yield* output.emit(result);
		return result satisfies DeployResult;
	}

	const { cloud, cluster } = yield* connect(plan);
	const region = yield* startRollout(plan, cloud, cluster, change);
	// After the reads that check the token, the cluster, and the secrets, and before anything is
	// built, registered, or uploaded.
	const built = existingBuild === undefined ? yield* buildStage(plan, cloud, options, staging) : yield* readyBuild(cloud, existingBuild, cluster);
	return (yield* rolloutStage(plan, cloud, cluster, region, change, built)) satisfies DeployResult;
}, Effect.scoped);

/** Builds the Worker's image and uploads it to the cluster, and rolls out nothing. Returns the ready build. @internal */
export const build = Effect.fn("Deploy.build")(function* (options: BuildOptions, staging: Staging = "private") {
	yield* rejectVariableAsEnvironment(options);
	yield* claimOutdir(options);
	const plan = yield* prepare(options, true);
	yield* checkImage(plan, options);
	const { cloud } = yield* connect(plan);
	// Reading the regions checks the token and the cluster before anything is built.
	yield* cloud.listRegions();
	return yield* buildStage(plan, cloud, options, staging);
}, Effect.scoped);

/** Rolls a runner pool out to a ready build, as `orange deploy --build <id>` does. @internal */
export const rollout = Effect.fn("Deploy.rollout")(function* (options: RolloutOptions) {
	yield* rejectVariableAsEnvironment(options);
	const plan = yield* prepare(options, true);
	const change = yield* environmentChange(plan, options);
	const { cloud, cluster } = yield* connect(plan);
	const region = yield* startRollout(plan, cloud, cluster, change);
	return yield* rolloutStage(plan, cloud, cluster, region, change, yield* readyBuild(cloud, options.build, cluster));
});

// Other deploy CLIs set a variable with `--env KEY=VAL`, so a user may pass one here.
function rejectVariableAsEnvironment(options: TargetOptions): Effect.Effect<void, UsageError> {
	return options.environment?.includes("=") === true
		? Effect.fail(new UsageError({ message: "-e, --env selects a Wrangler environment, not a variable. Set a variable with --var NAME:value." }))
		: Effect.void;
}

// The directory of the call, and its configuration file as an absolute path.
function locate(options: TargetOptions): { configPath: string | undefined; cwd: string } {
	const configPath =
		options.configPath === undefined ? undefined : options.cwd === undefined ? resolve(options.configPath) : resolve(options.cwd, options.configPath);
	const cwd = options.cwd !== undefined ? resolve(options.cwd) : configPath === undefined ? process.cwd() : dirname(configPath);
	return { configPath, cwd };
}

// As the pinned Wrangler 4.129.0 finds its configuration (`findWranglerConfig` and empathic's
// `file` in wrangler-dist/cli.js): the nearest regular `wrangler.json` in `from` or a parent, else
// the nearest `wrangler.jsonc`, else the nearest `wrangler.toml`. The CLI and the SDK both use this.
function findWranglerConfig(from: string): string | undefined {
	for (const name of ["wrangler.json", "wrangler.jsonc", "wrangler.toml"]) {
		for (let directory = from; ; directory = dirname(directory)) {
			const path = join(directory, name);
			if (statSync(path, { throwIfNoEntry: false })?.isFile() === true) return path;
			if (directory === parse(directory).root) break;
		}
	}
	return undefined;
}

// The paths and images that running calls in this process write. Two calls that name the same
// `outdir` or image tag would overwrite each other's build context or image.
const claimed = new Set<string>();

function claim(key: string, message: string): Effect.Effect<void, DeployError, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.suspend(() => {
			if (claimed.has(key)) return Effect.fail(refused(message));
			claimed.add(key);
			return Effect.void;
		}),
		() => Effect.sync(() => claimed.delete(key)),
	);
}

// Claimed before anything else runs, so of two calls started together the second always refuses.
function claimOutdir(options: BuildOptions): Effect.Effect<void, DeployError, Scope.Scope> {
	if (options.outdir === undefined) return Effect.void;
	const outdir = resolve(locate(options).cwd, options.outdir);
	return claim(
		`outdir:${outdir}`,
		`Another deploy in this process is writing to outdir ${outdir}. Give each deploy that runs at the same time its own outdir, or leave it out.`,
	);
}

const prepare = Effect.fnUntraced(function* (options: DeployOptions, needsCredentials: boolean) {
	const { nodeCount } = options;
	if (nodeCount !== undefined && (!Number.isInteger(nodeCount) || nodeCount < 1)) {
		return yield* new UsageError({ message: `--node-count must be a whole number of at least 1, not ${nodeCount}` });
	}
	const { configPath, cwd } = locate(options);
	const { organization, ...resolved } = yield* (yield* Credentials).resolve({
		cloudApi: options.cloudApi,
		cluster: options.cluster,
		cwd,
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
	if (needsCredentials) yield* requireCredentials(target);

	// Found here for every caller, so the CLI and the SDK pick the same file from the same `cwd`.
	const found = configPath ?? findWranglerConfig(cwd);
	if (found === undefined && cwd !== process.cwd()) {
		return yield* new WorkerConfigError({
			message: `No Wrangler configuration found in ${cwd} or its parent directories. Pass configPath, or a cwd inside a Worker project.`,
			reportable: false,
		});
	}
	const config = yield* (yield* WorkerConfig).load({
		deployed: true,
		...(found === undefined ? {} : { configPath: found }),
		...(options.environment === undefined ? {} : { environment: options.environment }),
	});
	if (config.assets !== undefined && !isInside(config.projectRoot, config.assets.directory)) {
		return yield* refused(`orange deploy copies the project directory only, so assets must be inside it: ${config.assets.directory}`);
	}
	// Checked by `checkImage` only where an image is made, so a rollout of any build works.
	const image = options.image ?? (config.workerName ?? "orange-worker").toLowerCase();
	// The random part keeps two deploys in the same second from tagging one image.
	const tag = options.tag ?? `${utcTimestamp(new Date())}-${randomBytes(2).toString("hex")}`;
	const otherBindings = new Set(
		config.bindings.filter((binding) => binding.type !== "plain_text" && binding.type !== "json").map((binding) => binding.binding),
	);
	return { config, cwd, image, otherBindings, reference: `${image}:${tag}`, tag, target } satisfies Plan;
});

// Docker refuses an image name or tag outside its grammar. Only a build makes an image.
function checkImage(plan: Plan, options: BuildOptions): Effect.Effect<void, DeployError | UsageError> {
	if (!imagePattern.test(plan.image)) {
		const message = `${options.image === undefined ? "The Worker name" : "--image"} ${JSON.stringify(plan.image)} is not a valid image name. Pass --image with lowercase letters, digits, and . _ - separators.`;
		return Effect.fail(options.image === undefined ? refused(message) : new UsageError({ message }));
	}
	if (!tagPattern.test(plan.tag)) {
		return Effect.fail(new UsageError({ message: `--tag ${JSON.stringify(plan.tag)} is not a valid image tag. Use letters, digits, _ . and -, up to 128 characters.` }));
	}
	return Effect.void;
}

// The variables and secrets of a rollout, and warnings about local secrets that stay out of it.
const environmentChange = Effect.fnUntraced(function* (plan: Plan, options: DeployOptions) {
	const output = yield* Output;
	const flags = { cwd: plan.cwd, secrets: options.secrets ?? [], secretsFiles: options.secretsFiles ?? [], vars: options.vars ?? [] };
	const change = yield* attempt(() => readEnvironmentChange(flags, plan.otherBindings), refused);
	for (const message of yield* attempt(() => undeployedSecretWarnings(plan.config.projectRoot, change), refused)) {
		yield* output.emit({ message, type: "warning" });
	}
	return change;
});

// Runs the custom build and writes the Dockerfile and build context. `keep` leaves a private
// directory in place, as a dry run returns its path. `remove` deletes it when the call ends.
const writeBuild = Effect.fnUntraced(function* (plan: Plan, options: DeployOptions, staging: Staging, privateDirectory: "keep" | "remove") {
	const output = yield* Output;
	const { config } = plan;
	const outdir =
		options.outdir !== undefined
			? resolve(plan.cwd, options.outdir)
			: staging === "project"
				? join(config.projectRoot, ".open-orange", "deploy")
				: privateDirectory === "keep"
					? yield* attempt(() => mkdtemp(join(tmpdir(), "open-orange-deploy-")), refused)
					: yield* Effect.acquireRelease(
							attempt(() => mkdtemp(join(tmpdir(), "open-orange-deploy-")), refused),
							(directory) => Effect.promise(() => rm(directory, { force: true, recursive: true })),
						);
	const warnings: string[] = [];
	const build = yield* attempt(async () => {
		// As `wrangler deploy` does. Its output must not mix with this command's own lines on stdout.
		if (config.build !== undefined) await runCustomBuild(config.build, process.stderr, createTheme(process.stderr));
		return await writeBuildContext(
			config.projectRoot,
			outdir,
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
			new Set((options.secretsFiles ?? []).map((path) => resolve(plan.cwd, path))),
		);
	}, refused);
	for (const message of warnings) yield* output.emit({ message, type: "warning" });
	return build;
});

function connect(plan: Plan): Effect.Effect<{ cloud: RivetCloudClient; cluster: string }, CredentialsError, RivetCloud> {
	return Effect.gen(function* () {
		const { auth, cluster } = yield* requireCredentials(plan.target);
		const cloud = (yield* RivetCloud).connect({
			apiUrl: plan.target.apiUrl,
			cluster,
			...(plan.target.organization === undefined ? {} : { organization: plan.target.organization }),
			token: (force) => auth.token(force),
		});
		return { cloud, cluster };
	});
}

// Reading the regions checks the token and the cluster before anything is built. Secrets are
// checked next, so a missing secret or a full cluster refuses in seconds.
const startRollout = Effect.fnUntraced(function* (plan: Plan, cloud: RivetCloudClient, cluster: string, change: EnvironmentChange | undefined) {
	const output = yield* Output;
	const region = yield* resolveRegion(yield* cloud.listRegions(), cluster, plan.target.region);
	yield* output.emit({ cluster, image: plan.image, pool: plan.target.pool, region: region.region, type: "start" });
	if (change !== undefined) yield* checkSecrets(cloud, cluster, change);
	return region;
});

// Builds the image after the Docker preflight, uploads it, and waits until it is ready.
const buildStage = Effect.fnUntraced(function* (plan: Plan, cloud: RivetCloudClient, options: BuildOptions, staging: Staging) {
	if (options.tag !== undefined) {
		yield* claim(
			`image:${plan.reference}`,
			`Another deploy in this process is building image ${plan.reference}. Give each deploy that runs at the same time its own tag, or leave it out.`,
		);
	}
	yield* (yield* ImageBuilder).preflight();
	const context = yield* writeBuild(plan, options, staging, "remove");
	const buildId = yield* buildAndUpload(cloud, context, plan.reference);
	return { buildId, reference: plan.reference } satisfies BuildResult;
});

// A build that `rollout` or `deploy --build` names. Rivet Cloud may not report its image.
const readyBuild = Effect.fnUntraced(function* (cloud: RivetCloudClient, buildId: string, cluster: string) {
	const build = yield* cloud.getBuild(buildId);
	if (build.status !== "ready") return yield* buildNotReady(build, cluster);
	return { buildId: build.build_id, reference: build.image ?? undefined };
});

const rolloutStage = Effect.fnUntraced(function* (
	plan: Plan,
	cloud: RivetCloudClient,
	cluster: string,
	region: RivetRegion,
	change: EnvironmentChange | undefined,
	built: { buildId: string; reference: string | undefined },
) {
	const output = yield* Output;
	const { target } = plan;
	const { buildId } = built;
	const previous = yield* cloud.getPool(region.region, target.pool);
	const next = yield* attempt(() => mergePoolEnvironment(previous?.env, change, plan.otherBindings), refused);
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
		...(built.reference === undefined ? {} : { reference: built.reference }),
		region: region.region,
		type: "deployed",
		url: pool.endpoints.public ?? region.endpoints.public,
	};
	yield* output.emit(result);
	return result;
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
