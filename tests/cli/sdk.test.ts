// The library entry, `src/index.ts`, as a program that deploys from its own tooling uses it: each
// test runs a consumer script in a process of its own, against the Rivet Cloud API double.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { copyProject, repositoryRoot } from "../harness/orange-dev.js";
import { startRivetCloudDouble } from "../harness/rivet-cloud-double.js";

const execFileAsync = promisify(execFile);
const token = "cloud-token-value-7f3a";

const imports = `import * as ConfigProvider from ${JSON.stringify(import.meta.resolve("effect/ConfigProvider"))};
import * as Effect from ${JSON.stringify(import.meta.resolve("effect/Effect"))};
import * as Layer from ${JSON.stringify(import.meta.resolve("effect/Layer"))};
import * as orange from ${JSON.stringify(pathToFileURL(join(repositoryRoot, "src", "index.ts")).href)};
`;

// Runs `body` as an ES module in a new process, from `cwd`, with a HOME that holds no `orange login`
// session or ~/.rivet/credentials. The developer's shell chooses no cluster, token, or Docker context.
// Resolves to what the script printed with `console.log` as its last line, parsed as JSON.
async function runConsumer(body: string, options: { cwd: string; env?: NodeJS.ProcessEnv }): Promise<unknown> {
	const directory = await mkdtemp(join(tmpdir(), "open-orange-sdk-"));
	try {
		const script = join(directory, "consumer.mts");
		await writeFile(script, `${imports}\n${body}\nprocess.exit(0);\n`, { flag: "wx" });
		const shell = Object.fromEntries(
			Object.entries(process.env).filter(([name]) => !name.startsWith("RIVET_") && name !== "DOCKER_CONTEXT" && name !== "WRANGLER_LOG"),
		);
		const { stdout } = await execFileAsync(process.execPath, ["--import", import.meta.resolve("tsx"), script], {
			cwd: options.cwd,
			env: { ...shell, HOME: directory, ...options.env },
			maxBuffer: 16 * 1024 * 1024,
		});
		return JSON.parse(stdout.trimEnd().split("\n").at(-1) ?? "null");
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
}

async function workerProject(name: string, extra: Record<string, unknown> = {}): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), `open-orange-sdk-${name}-`));
	await writeFile(join(directory, "worker.js"), 'export default { fetch: () => new Response("ok") };\n');
	await writeFile(join(directory, "wrangler.jsonc"), JSON.stringify({ compatibility_date: "2026-09-03", main: "./worker.js", name, ...extra }));
	return directory;
}

async function link(directory: string, cluster: string): Promise<void> {
	await mkdir(join(directory, ".rivet"), { recursive: true });
	await writeFile(join(directory, ".rivet", "project.json"), JSON.stringify({ cluster }));
}

// A `docker` on PATH that answers as a running daemon does: `docker image save` writes a small file.
async function fakeDockerPath(directory: string): Promise<string> {
	await mkdir(join(directory, "bin"));
	await writeFile(
		join(directory, "bin", "docker"),
		`#!/bin/sh\ncase "$1" in\n  version) echo 27.0.0 ;;\n  image) [ "$2" = save ] && printf 'fake image' > "$4" ;;\nesac\n`,
		{ flag: "wx", mode: 0o755 },
	);
	return `${join(directory, "bin")}${delimiter}${process.env.PATH ?? ""}`;
}

test("a tool linked to one cluster deploys two Workers to the clusters that each Worker's project is linked to", async () => {
	const alpha = await startRivetCloudDouble({ builds: { bld_ready: "ready" }, cluster: "alpha", regions: ["iad"], token });
	const beta = await startRivetCloudDouble({ builds: { bld_ready: "ready" }, cluster: "beta", regions: ["iad"], token });
	const tool = await mkdtemp(join(tmpdir(), "open-orange-sdk-tool-"));
	const first = await workerProject("first");
	const second = await workerProject("second");
	try {
		await link(tool, "prod");
		await link(first, "alpha");
		await link(second, "beta");
		const result = await runConsumer(
			`const common = { build: "bld_ready", token: ${JSON.stringify(token)} };
const deployed = await Promise.all([
  orange.deploy({ ...common, cloudApi: ${JSON.stringify(alpha.url)}, configPath: ${JSON.stringify(join(first, "wrangler.jsonc"))} }),
  orange.deploy({ ...common, cloudApi: ${JSON.stringify(beta.url)}, cwd: ${JSON.stringify(second)}, configPath: "wrangler.jsonc" }),
]);
console.log(JSON.stringify(deployed.map((result) => result.type === "deployed" ? result.cluster : result.type)));`,
			{ cwd: tool },
		);
		assert.deepEqual(result, ["alpha", "beta"]);
		assert.equal(alpha.pools.get("iad/default")?.build_id, "bld_ready");
		assert.equal(beta.pools.get("iad/default")?.build_id, "bld_ready");
	} finally {
		await Promise.all([alpha.close(), beta.close()]);
		await Promise.all([tool, first, second].map((directory) => rm(directory, { force: true, recursive: true })));
	}
});

test("the SDK and orange deploy pick the same Wrangler configuration in a repository with configurations at two levels", async () => {
	const repository = await mkdtemp(join(tmpdir(), "open-orange-sdk-repo-"));
	const tool = await mkdtemp(join(tmpdir(), "open-orange-sdk-tool-"));
	const contexts: string[] = [];
	try {
		const api = join(repository, "apps", "api");
		await mkdir(api, { recursive: true });
		for (const [directory, file, name] of [
			[repository, "wrangler.json", "root-worker"],
			[api, "wrangler.jsonc", "api-worker"],
		] as const) {
			await writeFile(join(directory, "worker.js"), 'export default { fetch: () => new Response("ok") };\n');
			await writeFile(join(directory, file), JSON.stringify({ compatibility_date: "2026-09-03", main: "./worker.js", name }));
		}
		const options = { cluster: "acme", cwd: api, dryRun: true, tag: "t1", token };
		const sdk = (await runConsumer(
			`const plan = await orange.deploy(${JSON.stringify(options)});
console.log(JSON.stringify(plan));`,
			{ cwd: tool },
		)) as { dockerfile: string; reference: string };
		contexts.push(dirname(sdk.dockerfile));
		const shell = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("RIVET_")));
		const { stdout } = await execFileAsync(
			process.execPath,
			["--import", import.meta.resolve("tsx"), join(repositoryRoot, "src", "bin.ts"), "deploy", "--dry-run", "--json", "--cluster", "acme", "--token", token, "--tag", "t1"],
			{ cwd: api, env: { ...shell, HOME: tool } },
		);
		const cli = JSON.parse(stdout.trimEnd().split("\n").at(-1) ?? "null") as { reference: string };
		// Wrangler looks for wrangler.json in every parent before it looks for wrangler.jsonc.
		assert.deepEqual([sdk.reference, cli.reference], ["root-worker:t1", "root-worker:t1"]);
	} finally {
		await Promise.all([repository, tool, ...contexts].map((directory) => rm(directory, { force: true, recursive: true })));
	}
});

test("two dry runs of one project at once each write their own build context, and two that share an outdir refuse the second", async () => {
	const project = await copyProject(join(repositoryRoot, "examples", "hello-durable-object"));
	const outdir = await mkdtemp(join(tmpdir(), "open-orange-sdk-outdir-"));
	const contexts: string[] = [];
	try {
		const configPath = join(project.directory, "wrangler.jsonc");
		const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
		await writeFile(configPath, JSON.stringify({ ...config, env: { production: {}, staging: {} } }));
		const result = (await runConsumer(
			`const options = { cluster: "acme", configPath: ${JSON.stringify(configPath)}, dryRun: true, token: ${JSON.stringify(token)} };
const plans = await Promise.all(["staging", "production"].map((environment) => orange.deploy({ ...options, environment })));
const shared = await Promise.allSettled(["staging", "production"].map((environment) => orange.deploy({ ...options, environment, outdir: ${JSON.stringify(outdir)} })));
console.log(JSON.stringify({
  dockerfiles: plans.map((plan) => plan.type === "dry_run" ? plan.dockerfile : undefined),
  shared: shared.map((outcome) => outcome.status === "fulfilled" ? outcome.value.type : { tag: outcome.reason._tag, message: outcome.reason.message }),
}));`,
			{ cwd: repositoryRoot },
		)) as { dockerfiles: string[]; shared: unknown[] };
		contexts.push(...result.dockerfiles.map((path) => dirname(path)));
		const [staging, production] = await Promise.all(result.dockerfiles.map((path) => readFile(path, "utf8")));
		assert.notEqual(result.dockerfiles[0], result.dockerfiles[1]);
		assert.match(staging ?? "", /"--env","staging"/);
		assert.match(production ?? "", /"--env","production"/);
		assert.deepEqual(result.shared, [
			"dry_run",
			{
				message: `Another deploy in this process is writing to outdir ${outdir}. Give each deploy that runs at the same time its own outdir, or leave it out.`,
				tag: "DeployError",
			},
		]);
	} finally {
		await project.dispose();
		await Promise.all([outdir, ...contexts].map((directory) => rm(directory, { force: true, recursive: true })));
	}
});

test("a deploy whose onEvent throws or rejects still resolves to the rollout, and reports each listener error as a process warning", async () => {
	const cloud = await startRivetCloudDouble({ builds: { bld_ready: "ready" }, cluster: "acme", regions: ["iad"], token });
	const project = await workerProject("listener");
	try {
		const result = await runConsumer(
			`const warnings = [];
process.on("warning", (warning) =>
  warnings.push({ cause: warning.cause instanceof Error ? warning.cause.message : typeof warning.cause, message: warning.message, name: warning.name }),
);
const deployed = await orange.deploy({
  build: "bld_ready",
  cloudApi: ${JSON.stringify(cloud.url)},
  cluster: "acme",
  configPath: ${JSON.stringify(join(project, "wrangler.jsonc"))},
  token: ${JSON.stringify(token)},
  onEvent: (event) => {
    // A value without a prototype cannot become a string.
    if (event.type === "start") return Promise.reject(Object.create(null));
    if (event.type === "rollout") throw Object.create(null);
    if (event.type === "deployed") throw new Error("metrics client crashed");
  },
});
await new Promise((resolve) => setTimeout(resolve, 100));
console.log(JSON.stringify({ type: deployed.type, warnings }));`,
			{ cwd: project },
		);
		assert.deepEqual(result, {
			type: "deployed",
			warnings: [
				{ cause: "object", message: "onEvent failed on the start event", name: "OpenOrangeEventListenerWarning" },
				{ cause: "object", message: "onEvent failed on the rollout event", name: "OpenOrangeEventListenerWarning" },
				{ cause: "metrics client crashed", message: "onEvent failed on the deployed event", name: "OpenOrangeEventListenerWarning" },
			],
		});
		assert.equal(cloud.pools.get("iad/default")?.build_id, "bld_ready");
	} finally {
		await cloud.close();
		await rm(project, { force: true, recursive: true });
	}
});

test("a library call that fails on its Wrangler configuration leaves the caller's WRANGLER_LOG as it was", async () => {
	const project = await workerProject("bad-config", { kv_namespace: [{ binding: "CACHE", id: "abc" }] });
	try {
		const result = await runConsumer(
			`const failure = await orange.deploy({ cluster: "acme", configPath: ${JSON.stringify(join(project, "wrangler.jsonc"))}, dryRun: true }).then(() => "deployed", (error) => error._tag);
console.log(JSON.stringify({ failure, level: process.env.WRANGLER_LOG }));`,
			{ cwd: project, env: { WRANGLER_LOG: "debug" } },
		);
		assert.deepEqual(result, { failure: "WorkerConfigError", level: "debug" });
	} finally {
		await rm(project, { force: true, recursive: true });
	}
});

test("a pipeline builds once and rolls the same build out to two pools, uploading one image", async () => {
	const cloud = await startRivetCloudDouble({ cluster: "acme", regions: ["iad"], token });
	const project = await copyProject(join(repositoryRoot, "examples", "hello-durable-object"));
	try {
		const options = { cloudApi: cloud.url, cluster: "acme", configPath: join(project.directory, "wrangler.jsonc"), token };
		const result = (await runConsumer(
			`const options = ${JSON.stringify(options)};
const built = await orange.build(options);
const pools = [];
for (const pool of ["blue", "green"]) pools.push(await orange.rollout({ ...options, build: built.buildId, pool }));
console.log(JSON.stringify({ built, pools }));`,
			{ cwd: project.directory, env: { PATH: await fakeDockerPath(project.directory) } },
		)) as { built: { buildId: string; reference: string }; pools: unknown[] };
		const { buildId, reference } = result.built;
		assert.match(reference, /^hello-durable-object:\d{8}-\d{6}-[0-9a-f]{4}$/);
		assert.equal(cloud.uploads.length, 1);
		assert.equal(cloud.uploads[0]?.matchesBuild, true);
		assert.deepEqual(
			result.pools,
			["blue", "green"].map((pool) => ({
				buildId,
				cluster: "acme",
				pool,
				reference,
				region: "iad",
				type: "deployed",
				url: `https://${pool}.iad.acme.rivet.test`,
			})),
		);
		assert.equal(cloud.pools.get("iad/blue")?.build_id, buildId);
		assert.equal(cloud.pools.get("iad/green")?.build_id, buildId);
	} finally {
		await cloud.close();
		await project.dispose();
	}
});

test("a Worker whose name is no Docker image name builds with its own image name, and that build rolls out", async () => {
	const cloud = await startRivetCloudDouble({ cluster: "acme", regions: ["iad"], token });
	const project = await workerProject("_api");
	try {
		const options = { cloudApi: cloud.url, cluster: "acme", configPath: join(project, "wrangler.jsonc"), token };
		const result = await runConsumer(
			`const options = ${JSON.stringify(options)};
const built = await orange.build({ ...options, image: "api" });
const deployed = await orange.rollout({ ...options, build: built.buildId }).then((result) => result.type, (error) => error.message);
console.log(JSON.stringify({ deployed, reference: built.reference.split(":")[0] }));`,
			{ cwd: project, env: { PATH: await fakeDockerPath(project) } },
		);
		assert.deepEqual(result, { deployed: "deployed", reference: "api" });
	} finally {
		await cloud.close();
		await rm(project, { force: true, recursive: true });
	}
});

// A tool that holds the settings of several clusters replaces the environment with its own
// `ConfigProvider`.
test("a library deploy whose ConfigProvider sets no token never uses the token in the process environment", async () => {
	const cloud = await startRivetCloudDouble({ builds: { bld_ready: "ready" }, cluster: "acme", regions: ["iad"], token });
	const project = await workerProject("config-provider");
	try {
		const result = await runConsumer(
			`const result = await orange.deployEffect({ build: "bld_ready", cloudApi: ${JSON.stringify(cloud.url)}, configPath: ${JSON.stringify(join(project, "wrangler.jsonc"))} }).pipe(
  Effect.provide(Layer.merge(orange.deployLiveLayer, orange.eventOutputLayer())),
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ RIVET_CLUSTER: "acme" }))),
  Effect.match({ onFailure: (error) => ({ failure: error._tag, message: error.message }), onSuccess: (deployed) => ({ deployed: deployed.type }) }),
  Effect.runPromise,
);
console.log(JSON.stringify(result));`,
			// A valid token in the shell.
			{ cwd: project, env: { RIVET_CLOUD_TOKEN: token } },
		);
		assert.deepEqual(result, {
			failure: "CredentialsError",
			message: "orange deploy needs Rivet Cloud credentials. Run `orange login`, or set RIVET_CLOUD_TOKEN or pass --token for CI.",
		});
		assert.deepEqual(cloud.requests, [], "nothing reached Rivet Cloud");
	} finally {
		await cloud.close();
		await rm(project, { force: true, recursive: true });
	}
});
