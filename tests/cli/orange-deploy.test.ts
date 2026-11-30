import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { copyProject, repositoryRoot, type TemporaryProject, withDeadline } from "../harness/orange-dev.js";
import { type RivetCloudDouble, type RivetCloudDoubleOptions, startRivetCloudDouble } from "../harness/rivet-cloud-double.js";

const cliEntrypoint = join(repositoryRoot, "src", "bin.ts");
const execFileAsync = promisify(execFile);
const token = "cloud-token-value-7f3a";
const cluster = "acme";

// Image builds need a running Docker daemon.
const dockerSkip =
	spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0
		? false
		: "Docker is not running, so orange deploy cannot build an image here";

// The developer's shell must not choose the cluster, token, Rivet endpoint, or Docker context for a test.
function cleanEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.startsWith("RIVET_") && !name.startsWith("RIVETKIT_") && name !== "DOCKER_CONTEXT"),
	);
	return { ...env, ...extra };
}

async function orangeDeploy(
	project: TemporaryProject,
	args: readonly string[],
	env: NodeJS.ProcessEnv = {},
): Promise<{ code: number | null; output: string; stderr: string; stdout: string }> {
	const child = spawn(
		process.execPath,
		["--import", "tsx", cliEntrypoint, "deploy", "--config", join(project.directory, "wrangler.jsonc"), ...args],
		{ cwd: repositoryRoot, env: cleanEnvironment(env), stdio: ["ignore", "pipe", "pipe"] },
	);
	let output = "";
	let stderr = "";
	let stdout = "";
	child.stdout.on("data", (chunk: Buffer) => {
		output += chunk.toString();
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk: Buffer) => {
		output += chunk.toString();
		stderr += chunk.toString();
	});
	const code = await withDeadline(
		new Promise<number | null>((resolveExit) => child.once("exit", resolveExit)),
		"orange deploy",
		600_000,
	);
	return { code, output, stderr, stdout };
}

// A `docker` on PATH that answers as a running daemon does, without one: `docker image save` writes
// a small file in place of the image. `version` runs the given shell code instead, when set.
async function withFakeDocker(body: (path: string) => Promise<void>, version = "echo 27.0.0"): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "open-orange-fake-docker-"));
	try {
		await writeFile(
			join(directory, "docker"),
			`#!/bin/sh\ncase "$1" in\n  version) ${version} ;;\n  image) [ "$2" = save ] && printf 'fake image' > "$4" ;;\nesac\n`,
			{ flag: "wx", mode: 0o755 },
		);
		await body(`${directory}${delimiter}${process.env.PATH ?? ""}`);
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
}

// Each call gets its own image tag, and the image that a real build makes is removed afterwards,
// also when the test fails. Each image is about 2 GB.
async function withDeploy(
	options: Partial<RivetCloudDoubleOptions>,
	body: (cloud: RivetCloudDouble, project: TemporaryProject, env: NodeJS.ProcessEnv, tag: string) => Promise<void>,
): Promise<void> {
	const cloud = await startRivetCloudDouble({ cluster, regions: ["iad"], token, ...options });
	const project = await copyProject(join(repositoryRoot, "examples", "hello-durable-object"));
	const tag = `test-${randomBytes(4).toString("hex")}`;
	try {
		await body(cloud, project, { RIVET_CLOUD_TOKEN: token, RIVET_CLUSTER: cluster }, tag);
	} finally {
		spawnSync("docker", ["image", "rm", "--force", `hello-durable-object:${tag}`], { stdio: "ignore" });
		await project.dispose();
		await cloud.close();
	}
}

const deployDirectory = (project: TemporaryProject): string => join(project.directory, ".open-orange", "deploy");

test("orange deploy builds, uploads, and rolls out a new pool, then prints its public URL", { skip: dockerSkip }, async () => {
	await withDeploy({}, async (cloud, project, env, tag) => {
		const { code, output, stdout } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--tag", tag], env);
		assert.equal(code, 0, output);
		assert.equal(cloud.uploads.length, 1, output);
		assert.deepEqual(
			{ ...cloud.uploads[0], bytes: undefined },
			{ bytes: undefined, isImageTarball: true, matchesBuild: true },
			"the upload is the image tarball with the declared size and MD5",
		);
		const pool = cloud.pools.get("iad/default");
		assert.ok(pool?.build_id?.startsWith("bld_") === true, output);
		assert.deepEqual(pool.cidr_allowlist, []);
		assert.match(stdout, new RegExp(`✓ Deployed hello-durable-object:${tag} to pool default in iad`));
		assert.match(stdout, /URL +https:\/\/default\.iad\.acme\.rivet\.test/);
		assert.ok(!output.includes(token), "the token is never printed");
	});
});

test("a build that fails with a user fault stops the deploy with its reason and leaves the pool alone", { skip: dockerSkip }, async () => {
	await withDeploy(
		{ buildOutcome: { code: "image_platform", fault: "user", message: "The image is not built for linux/amd64." } },
		async (cloud, project, env, tag) => {
			const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--tag", tag], env);
			assert.equal(code, 1, output);
			assert.match(output, /Build bld_\w+ failed with image_platform: The image is not built for linux\/amd64\. Fix the image and deploy again\./);
			assert.ok(!cloud.requests.some((request) => request.includes("/runner-pools/")), cloud.requests.join("\n"));
			assert.equal(cloud.pools.size, 0);
		},
	);
});

test("an upload that storage refuses fails with the storage reason, is never retried or completed", async () => {
	await withDeploy(
		{ uploadRejection: { code: "BadDigest", message: "The Content-MD5 you specified did not match what we received.", status: 400 } },
		async (cloud, project, env, tag) => {
			await withFakeDocker(async (PATH) => {
				const human = await orangeDeploy(project, ["--cloud-api", cloud.url, "--tag", tag], { ...env, PATH });
				assert.equal(human.code, 1, human.output);
				assert.match(human.output, /Failed to upload the image\. Storage answered HTTP 400 BadDigest: The Content-MD5 you specified did not match what we received\./);
				assert.doesNotMatch(human.output, /Upload attempt|Retrying/);

				const json = await orangeDeploy(project, ["--cloud-api", cloud.url, "--tag", tag, "--json"], { ...env, PATH });
				assert.equal(json.code, 1, json.output);
				assert.deepEqual(
					jsonLines(json.stdout).map((event) => event.type),
					["start", "image_build", "upload", "failure"],
				);
			});
			assert.equal(cloud.uploads.length, 2, "storage received one upload per deploy");
			assert.ok(!cloud.requests.some((request) => request.endsWith("/complete")), cloud.requests.join("\n"));
			assert.equal(cloud.pools.size, 0);
		},
	);
});

test("an upload that storage times out fails with that reason, and its HTML error page is never printed", { skip: dockerSkip }, async () => {
	const html = "<!DOCTYPE html>\n<html lang=en>\n  <title>Error 408 (Request Timeout)!!1</title>\n  <p>Your client has taken too long to issue its request.</p>\n</html>\n";
	await withDeploy({ uploadRejection: { html, status: 408 } }, async (cloud, project, env) => {
		const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url], env);
		assert.equal(code, 1, output);
		assert.match(output, /Failed to upload the image after 3 attempts\. Storage stopped receiving it and timed the upload out \(HTTP 408\)\. Check the connection, then deploy again\./);
		assert.ok(!/DOCTYPE|Request\+?Timeout|%3Chtml/i.test(output), output);
		assert.ok(!cloud.requests.some((request) => request.endsWith("/complete")), cloud.requests.join("\n"));
		assert.equal(cloud.pools.size, 0);
	});
});

test("an upload that loses its connection is sent again, and storage gets the whole image once", { skip: dockerSkip }, async () => {
	await withDeploy({ dropConnections: { uploads: 1 } }, async (cloud, project, env, tag) => {
		const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--tag", tag], env);
		assert.equal(code, 0, output);
		assert.match(output, /Upload attempt 1 failed\. The connection failed: .+ Retrying in 1 s…/);
		assert.deepEqual(
			cloud.uploads.map((upload) => ({ ...upload, bytes: undefined })),
			[{ bytes: undefined, isImageTarball: true, matchesBuild: true }],
			"storage received the whole image once",
		);
		assert.ok(cloud.pools.get("iad/default")?.build_id?.startsWith("bld_") === true, output);
	});
});

test("a build registration whose answer is lost is not sent again, so Rivet Cloud holds one build", { skip: dockerSkip }, async () => {
	await withDeploy({ dropConnections: { builds: 1 } }, async (cloud, project, env, tag) => {
		const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--tag", tag], env);
		assert.equal(code, 1, output);
		assert.match(output, /Failed to register a build on cluster acme\. Couldn't reach Rivet Cloud at /);
		assert.doesNotMatch(output, /Looks like a bug/);
		assert.equal(cloud.requests.filter((request) => request.startsWith("POST ") && request.endsWith("/builds")).length, 1, cloud.requests.join("\n"));
		assert.equal(cloud.pools.size, 0);
	});
});

test("an upload that loses its connection on every attempt fails with what to do next, and no bug report link", { skip: dockerSkip }, async () => {
	await withDeploy({ dropConnections: { uploads: 3 } }, async (cloud, project, env, tag) => {
		const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--tag", tag], env);
		assert.equal(code, 1, output);
		assert.match(output, /Failed to upload the image after 3 attempts\. The connection failed: .+ Check the connection, then deploy again\./);
		assert.doesNotMatch(output, /Looks like a bug/);
		assert.ok(!cloud.requests.some((request) => request.endsWith("/complete")), cloud.requests.join("\n"));
		assert.equal(cloud.pools.size, 0);
	});
});

test("a rejected token fails before anything is built and names where the token comes from", async () => {
	await withDeploy({}, async (cloud, project, env) => {
		const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url], {
			...env,
			RIVET_CLOUD_TOKEN: "stale-token-value",
		});
		assert.equal(code, 1, output);
		assert.match(output, /Couldn't list the regions of cluster acme\. Rivet Cloud rejected the token: The bearer token is invalid or expired\./);
		assert.match(output, /Pass a valid Rivet Cloud token with --token or RIVET_CLOUD_TOKEN\./);
		assert.ok(!output.includes("stale-token-value"), "the token is never printed");
		assert.ok(!existsSync(deployDirectory(project)), "nothing is built for a rejected token");
	});
});

test("a cluster token that cannot create a new pool fails with what to do next, and no bug report link", async () => {
	await withDeploy({ builds: { bld_ready: "ready" }, tokenIsClusterToken: true }, async (cloud, project, env) => {
		const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--build", "bld_ready"], env);
		assert.equal(code, 1, output);
		assert.match(output, /Cluster tokens cannot create runner pool 'default'\./);
		assert.match(output, /Create pool default in the dashboard at https:\/\/dashboard\.rivet\.dev, or deploy once after `orange login`\./);
		assert.doesNotMatch(output, /organization that owns the cluster|Looks like a bug/);
		assert.equal(cloud.pools.size, 0);
	});
});

test("a cluster with several regions needs --region and lists them", async () => {
	await withDeploy({ regions: ["iad", "fra"] }, async (cloud, project, env) => {
		const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url], env);
		assert.equal(code, 1, output);
		assert.match(output, /Cluster acme has several regions: iad, fra\. Pass --region <region>\./);
		assert.ok(!existsSync(deployDirectory(project)), "nothing is built before the region is known");
	});
});

const existingPool = {
	build_id: "bld_old",
	cidr_allowlist: ["10.0.0.0/8", "203.0.113.7/32"],
	machine_type: "e2-medium",
	node_count: 2,
};

test("--build rolls the pool back to a ready build without building or uploading, and keeps its allowlist", async () => {
	await withDeploy(
		{ builds: { bld_old: "ready", bld_prev: "ready" }, pools: { "iad/web": existingPool }, regions: ["iad", "fra"] },
		async (cloud, project, env) => {
			const { code, output, stdout } = await orangeDeploy(
				project,
				["--cloud-api", cloud.url, "--region", "iad", "--pool", "web", "--build", "bld_prev"],
				env,
			);
			assert.equal(code, 0, output);
			assert.ok(!cloud.requests.some((request) => request === `POST /v2/clusters/${cluster}/builds`), cloud.requests.join("\n"));
			assert.equal(cloud.uploads.length, 0);
			assert.ok(!existsSync(deployDirectory(project)), "a rollback writes no build context");
			assert.deepEqual(cloud.poolUpdates, [{ build_id: "bld_prev", cidr_allowlist: existingPool.cidr_allowlist }]);
			assert.deepEqual(cloud.pools.get("iad/web"), { ...existingPool, build_id: "bld_prev" });
			assert.match(stdout, /URL +https:\/\/web\.iad\.acme\.rivet\.test/);
		},
	);
});

test("--build refuses a build that is not ready and leaves the pool alone", async () => {
	await withDeploy({ builds: { bld_bad: "failed" } }, async (cloud, project, env) => {
		const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--build", "bld_bad"], env);
		assert.equal(code, 1, output);
		assert.match(output, /Build bld_bad failed with image_invalid: not an image\./);
		assert.deepEqual(cloud.poolUpdates, []);
	});
});

test("a pool that goes down during the rollout fails with its reason and the rollback command", async () => {
	await withDeploy(
		{
			builds: { bld_new: "ready", bld_old: "ready" },
			poolOutcome: { fault: "user", message: "Runners exit right after they start.", state: "down" },
			pools: { "iad/default": existingPool },
		},
		async (cloud, project, env) => {
			const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--build", "bld_new"], env);
			assert.equal(code, 1, output);
			assert.match(output, /Pool default in region iad is down \(user fault\): Runners exit right after they start\./);
			assert.match(output, /Roll back with: orange deploy --cluster acme --region iad --pool default --build bld_old/);
		},
	);
});

const crashLoop = { fault: "user", message: "Build `bld_broken` failed: App keeps exiting.", state: "degraded" } as const;

// What Rivet Cloud reports for the pool when the deploy is over, as any API client reads it.
async function readPool(cloud: RivetCloudDouble, pool: string): Promise<unknown> {
	const response = await fetch(`${cloud.url}/v2/clusters/${cluster}/regions/iad/runner-pools/${pool}`, {
		headers: { authorization: `Bearer ${token}` },
	});
	const { build_id, status } = (await response.json()) as { build_id: string; status: { replicas: unknown; state: string } };
	return { build_id, replicas: status.replicas, state: status.state };
}

test("a deploy prints success only after the new build rolled out, even when the first read still shows the old ready pool", async () => {
	await withDeploy(
		{ builds: { bld_new: "ready", bld_old: "ready" }, pools: { "iad/default": existingPool }, staleReads: 1 },
		async (cloud, project, env) => {
			const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--build", "bld_new"], env);
			assert.equal(code, 0, output);
			assert.match(output, /✓ Deployed .* to pool default in iad/);
			assert.deepEqual(await readPool(cloud, "default"), {
				build_id: "bld_new",
				replicas: { desired: 2, ready: 2, updated: 2 },
				state: "ready",
			});
		},
	);
});

test("a deploy whose Worker keeps crashing fails, even when the first read still shows the old ready pool", async () => {
	await withDeploy(
		{ builds: { bld_broken: "ready", bld_old: "ready" }, poolOutcome: crashLoop, pools: { "iad/default": existingPool }, staleReads: 1 },
		async (cloud, project, env) => {
			const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--build", "bld_broken"], env);
			assert.equal(code, 1, output);
			assert.doesNotMatch(output, /Deployed/);
			assert.match(output, /Pool default in region iad is degraded \(user fault\): Build `bld_broken` failed: App keeps exiting\./);
			assert.match(output, /Roll back with: orange deploy --cluster acme --region iad --pool default --build bld_old/);
		},
	);
});

test("a rollback from a degraded pool succeeds, even when the first read still shows the old degraded status", async () => {
	await withDeploy(
		{
			builds: { bld_broken: "ready", bld_old: "ready" },
			pools: { "iad/default": { ...existingPool, build_id: "bld_broken" } },
			poolStatus: crashLoop,
			staleReads: 1,
		},
		async (cloud, project, env) => {
			const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--build", "bld_old"], env);
			assert.equal(code, 0, output);
			assert.doesNotMatch(output, /degraded|Roll back with/);
			assert.match(output, /✓ Deployed .* to pool default in iad/);
		},
	);
});

test("a failed rollout on a degraded pool never suggests rolling back to the broken build", async () => {
	await withDeploy(
		{
			builds: { bld_broken: "ready", bld_new: "ready" },
			poolOutcome: { fault: "user", message: "Runners exit right after they start.", state: "down" },
			pools: { "iad/default": { ...existingPool, build_id: "bld_broken" } },
			poolStatus: crashLoop,
		},
		async (cloud, project, env) => {
			const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--build", "bld_new"], env);
			assert.equal(code, 1, output);
			assert.match(output, /Pool default in region iad is down \(user fault\): Runners exit right after they start\./);
			assert.doesNotMatch(output, /Roll back with/);
		},
	);
});

test("redeploying the build a ready pool already runs succeeds at once, even when Rivet Cloud never reports a new status", async () => {
	await withDeploy(
		{ builds: { bld_old: "ready" }, pools: { "iad/default": existingPool }, staleReads: 1_000 },
		async (cloud, project, env) => {
			const started = Date.now();
			const { code, output } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--build", "bld_old"], env);
			assert.equal(code, 0, output);
			assert.match(output, /✓ Deployed .* to pool default in iad/);
			assert.ok(Date.now() - started < 30_000, `the deploy waited ${Date.now() - started} ms`);
		},
	);
});

test("--dry-run writes a credential-free runner image and calls no API", async () => {
	await withDeploy({}, async (cloud, project) => {
		await writeFile(join(project.directory, ".dev.vars"), "API_KEY=dev-secret-value\n");
		const { code, output, stdout } = await orangeDeploy(project, [
			"--dry-run",
			"--cloud-api",
			cloud.url,
			"--cluster",
			cluster,
			"--token",
			token,
			"--tag",
			"t1",
		]);
		assert.equal(code, 0, output);
		assert.deepEqual(cloud.requests, [], "a dry run sends nothing to Rivet Cloud");
		assert.match(stdout, /^Token +<redacted>$/m);
		assert.ok(!output.includes(token), "a dry run never prints the token");
		assert.ok(!output.includes("dev-secret-value"), "a dry run never prints a secret value");
		assert.match(output, /! \.dev\.vars sets API_KEY, which the image leaves out\. The pool keeps the secrets it has\. To send these, pass --secrets-file \.dev\.vars\./);

		const dockerfile = await readFile(join(deployDirectory(project), "Dockerfile"), "utf8");
		assert.match(dockerfile, /^CMD \["orange","serve","--config","wrangler.jsonc"\]$/m);
		// The cluster sets RIVET_ENDPOINT, RIVET_TOKEN, RIVET_NAMESPACE, and RIVET_POOL when the runner starts.
		assert.doesNotMatch(dockerfile, /RIVET/);
		assert.ok(!dockerfile.includes(token));
		const worker = join(deployDirectory(project), "context", "worker");
		assert.ok(existsSync(join(worker, "src", "index.ts")));
		assert.ok(!existsSync(join(worker, ".dev.vars")), ".dev.vars never enters the image");
		assert.match(
			stdout,
			new RegExp(`docker build --platform linux/amd64 -f ${join(deployDirectory(project), "Dockerfile")} -t hello-durable-object:t1 `),
		);
	});
});

test("an image installs agentOS and the sandbox providers only for a Worker that imports @cloudflare/sandbox", async () => {
	await withDeploy({}, async (cloud, project) => {
		const imageDependencies = async (): Promise<string[]> => {
			const { code, output } = await orangeDeploy(project, ["--dry-run", "--cloud-api", cloud.url, "--cluster", cluster, "--token", token, "--tag", "t1"]);
			assert.equal(code, 0, output);
			const manifest = JSON.parse(await readFile(join(deployDirectory(project), "context", "orange", "package.json"), "utf8"));
			const lockfile = await readFile(join(deployDirectory(project), "context", "orange", "pnpm-lock.yaml"), "utf8");
			// The frozen install in the image fails unless the lockfile's root lists the same packages.
			for (const name of ["@rivet-dev/agentos", "@rivet-dev/sandbox-adapter"]) {
				assert.equal(name in manifest.dependencies, lockfile.includes(`\n      '${name}':\n`), name);
			}
			return Object.keys(manifest.dependencies);
		};

		const plain = await imageDependencies();
		assert.ok(plain.includes("rivetkit"));
		assert.ok(!plain.includes("@rivet-dev/agentos"));
		assert.ok(!plain.includes("@rivet-dev/sandbox-adapter"));

		const entrypoint = join(project.directory, "src", "index.ts");
		await writeFile(entrypoint, `${await readFile(entrypoint, "utf8")}\nexport { getSandbox } from "@cloudflare/sandbox";\n`);
		const sandbox = await imageDependencies();
		assert.ok(sandbox.includes("@rivet-dev/agentos"));
		assert.ok(sandbox.includes("@rivet-dev/sandbox-adapter"));
	});
});

test("orange deploy refuses a variable Rivet sets, and invalid arguments with exit 2, before it builds or calls anything", async () => {
	await withDeploy({}, async (cloud, project, env) => {
		const secret = await orangeDeploy(project, ["--cloud-api", cloud.url, "--var", "RIVET_TOKEN:x"], env);
		assert.equal(secret.code, 1, secret.output);
		assert.match(secret.output, /Rivet or Orange sets RIVET_TOKEN on every runner/);

		const variable = await orangeDeploy(project, ["--cloud-api", cloud.url, "-e", "API_KEY=value"], env);
		assert.equal(variable.code, 2, variable.output);
		assert.match(variable.output, /-e, --env selects a Wrangler environment, not a variable/);

		const nodeCount = await orangeDeploy(project, ["--cloud-api", cloud.url, "--node-count", "0", "--json"], env);
		assert.equal(nodeCount.code, 2, nodeCount.output);
		assert.deepEqual(jsonLines(nodeCount.stdout), [
			{ hint: "Run orange deploy --help.", message: "--node-count must be a whole number of at least 1, not 0", type: "failure" },
		]);

		assert.deepEqual(cloud.requests, []);
		assert.ok(!existsSync(deployDirectory(project)));
	});
});

// Every stdout line of `--json` is one JSON object.
function jsonLines(stdout: string): Record<string, unknown>[] {
	return stdout
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("--json prints only JSON Lines, and the last one is the deployed build, pool, region, and cluster", async () => {
	await withDeploy({ builds: { bld_new: "ready", bld_old: "ready" }, pools: { "iad/default": existingPool } }, async (cloud, project, env) => {
		const { code, output, stdout } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--build", "bld_new", "--json"], env);
		assert.equal(code, 0, output);
		const events = jsonLines(stdout);
		// The image that Rivet Cloud holds for the build, not a name this deploy made up.
		assert.deepEqual(events.at(-1), {
			buildId: "bld_new",
			cluster,
			pool: "default",
			reference: "existing:1",
			region: "iad",
			type: "deployed",
			url: "https://default.iad.acme.rivet.test",
		});
		assert.deepEqual(
			events.map((event) => event.type),
			["start", "rollout", "deployed"],
		);
	});
});

test("a Rivet Cloud that keeps answering 503 fails the deploy with exit 1 after 3 attempts, and --json ends with the failure", async () => {
	await withDeploy({ serverError: 503 }, async (cloud, project, env) => {
		const { code, output, stderr, stdout } = await orangeDeploy(project, ["--cloud-api", cloud.url, "--build", "bld_new", "--json"], env);
		assert.equal(code, 1, output);
		const message = "Failed to list the regions of cluster acme (HTTP 503): Rivet Cloud is overloaded.";
		assert.deepEqual(jsonLines(stdout), [{ message, type: "failure" }]);
		// A failure that may be a bug offers a report on stderr, prefilled with the failure.
		const link = /Looks like a bug\? Report it: (\S+)/.exec(stderr)?.[1];
		assert.ok(link !== undefined, stderr);
		const report = new URL(link).searchParams;
		assert.equal(report.get("title"), `orange deploy: ${message}`);
		assert.ok(report.get("body")?.includes(message), report.get("body") ?? "");
		assert.deepEqual(cloud.requests, Array(3).fill(`GET /v2/clusters/${cluster}/regions`));
		assert.deepEqual(cloud.poolUpdates, []);
	});
});

test("without Docker or its daemon, a deploy fails before it runs the custom build, registers, or uploads anything", async () => {
	await withDeploy({}, async (cloud, project, env) => {
		// The project's own build writes a marker, so a build that ran before the check shows.
		const configPath = join(project.directory, "wrangler.jsonc");
		const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
		await writeFile(configPath, JSON.stringify({ ...config, build: { command: "echo built > built.marker" } }));
		const marker = join(project.directory, "built.marker");

		const emptyPath = await mkdtemp(join(tmpdir(), "open-orange-no-docker-"));
		try {
			const missing = await orangeDeploy(project, ["--cloud-api", cloud.url], { ...env, PATH: emptyPath });
			assert.equal(missing.code, 1, missing.output);
			assert.match(missing.output, /orange deploy needs Docker to build the image\. Install Docker, or pass --build <id>/);
			assert.doesNotMatch(missing.output, /Looks like a bug/);
		} finally {
			await rm(emptyPath, { force: true, recursive: true });
		}
		const daemonDown = `echo 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' >&2; exit 1`;
		await withFakeDocker(async (PATH) => {
			const stopped = await orangeDeploy(project, ["--cloud-api", cloud.url, "--json"], { ...env, PATH });
			assert.equal(stopped.code, 1, stopped.output);
			assert.deepEqual(jsonLines(stopped.stdout).at(-1), {
				message:
					"orange deploy can't reach the Docker daemon: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running? Start Docker, or pass --build <id> to roll out a build that exists.",
				type: "failure",
			});
			assert.doesNotMatch(stopped.stderr, /Looks like a bug/);
		}, daemonDown);
		assert.ok(!cloud.requests.some((request) => request.startsWith("POST ") || request === "PUT /upload"), cloud.requests.join("\n"));
		assert.ok(!existsSync(marker), "the custom build never ran");
		assert.ok(!existsSync(deployDirectory(project)), "nothing was built");
	});
});

test("--outdir refuses a directory that holds files orange deploy did not write", async () => {
	await withDeploy({}, async (cloud, project) => {
		const outdir = join(dirname(project.directory), "out");
		await mkdir(outdir);
		await writeFile(join(outdir, "notes.txt"), "keep me");
		const { code, output } = await orangeDeploy(project, ["--dry-run", "--cloud-api", cloud.url, "--outdir", outdir]);
		assert.equal(code, 1, output);
		assert.match(output, /--outdir .* holds files that orange deploy did not write: notes\.txt/);
		assert.equal(await readFile(join(outdir, "notes.txt"), "utf8"), "keep me");
		assert.ok(!existsSync(join(outdir, "Dockerfile")));
	});
});

// A program that runs the CLI in its own process, such as a release tool, changes the environment
// between commands.
test("two orange deploy runs in one process each use the cluster and token that the environment holds when it starts", async () => {
	const staging = await startRivetCloudDouble({ builds: { bld_ready: "ready" }, cluster: "staging", regions: ["iad"], token: "staging-token" });
	const production = await startRivetCloudDouble({ builds: { bld_ready: "ready" }, cluster: "production", regions: ["iad"], token: "production-token" });
	const project = await copyProject(join(repositoryRoot, "examples", "hello-durable-object"));
	try {
		const targets = [
			["staging", "staging-token", staging.url],
			["production", "production-token", production.url],
		];
		const script = join(project.directory, "release.mts");
		await writeFile(
			script,
			`import { runOrange } from ${JSON.stringify(pathToFileURL(cliEntrypoint).href)};
const io = { error: () => {}, log: () => {} };
const codes = [];
for (const [cluster, token, cloudApi] of ${JSON.stringify(targets)}) {
  process.env.RIVET_CLUSTER = cluster;
  process.env.RIVET_CLOUD_TOKEN = token;
  codes.push(await runOrange(["deploy", "--config", ${JSON.stringify(join(project.directory, "wrangler.jsonc"))}, "--build", "bld_ready", "--cloud-api", cloudApi], io));
}
console.log(JSON.stringify(codes));
process.exit(0);
`,
			{ flag: "wx" },
		);
		const { stdout } = await execFileAsync(process.execPath, ["--import", import.meta.resolve("tsx"), script], {
			cwd: project.directory,
			env: cleanEnvironment(),
		});
		assert.equal(stdout.trim(), "[0,0]");
		assert.equal(staging.pools.get("iad/default")?.build_id, "bld_ready");
		assert.equal(production.pools.get("iad/default")?.build_id, "bld_ready");
	} finally {
		await Promise.all([staging.close(), production.close()]);
		await project.dispose();
	}
});
