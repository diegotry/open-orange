import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { isRecord } from "../../src/unknown-values.js";
import { freePort } from "../harness/free-port.js";
import {
	copyProject,
	repositoryRoot,
	runOrange,
	startOrangeDev,
	type TemporaryProject,
	waitFor,
	withDeadline,
} from "../harness/orange-dev.js";
import { collectOutput, exited, startStandaloneEngine } from "../harness/orange-serve.js";

// Runs the cloudflare.config.ts project that Cloudflare's `cf` CLI reads, with the `cf` release in
// Orange's devDependencies installed in the project as a package manager would.
const cfPackage = realpathSync(join(repositoryRoot, "node_modules", "cf"));
const cliEntrypoint = fileURLToPath(new URL("../../src/bin.ts", import.meta.url));
const tsxLoader = import.meta.resolve("tsx");

async function withProject(run: (directory: string) => Promise<void>, options: { installCf?: boolean } = {}): Promise<void> {
	const project: TemporaryProject = await copyProject(join(repositoryRoot, "tests", "fixtures", "cloudflare-config"));
	try {
		if (options.installCf !== false) {
			await mkdir(join(project.directory, "node_modules"), { recursive: true });
			await symlink(cfPackage, join(project.directory, "node_modules", "cf"), "dir");
		}
		await run(project.directory);
	} finally {
		await project.dispose();
	}
}

async function editConfig(directory: string, edit: (source: string) => string): Promise<void> {
	const path = join(directory, "cloudflare.config.ts");
	await writeFile(path, edit(await readFile(path, "utf8")));
}

// Runs the CLI in `cwd` without --config, as a user runs it in their project.
async function orange(
	args: readonly string[],
	cwd: string,
	options: { environment?: NodeJS.ProcessEnv; nodeOptions?: readonly string[] } = {},
): Promise<{ code: number | null; output: string; stdout: string }> {
	const child = spawn(process.execPath, ["--import", tsxLoader, ...(options.nodeOptions ?? []), cliEntrypoint, ...args], {
		cwd,
		env: { ...process.env, ...options.environment, NO_COLOR: "1" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
	const output = collectOutput(child);
	const code = await withDeadline(exited(child), `orange ${args.join(" ")}`, 120_000);
	return { code, output: output(), stdout };
}

async function doctorEvents(directory: string): Promise<Record<string, unknown>[]> {
	const run = await orange(["doctor", "--cwd", directory, "--port", "0", "--json"], directory, {
		environment: { HOME: join(directory, ".home") },
	});
	assert.equal(run.code, 0, run.output);
	return run.stdout
		.trim()
		.split("\n")
		.map((line): unknown => JSON.parse(line))
		.filter(isRecord);
}

// No file of an image's build context holds any of `values`.
async function assertNotInContext(workerContext: string, values: readonly string[]): Promise<void> {
	for (const entry of await readdir(workerContext, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const path = join(entry.parentPath, entry.name);
		const contents = await readFile(path, "utf8");
		for (const value of values) assert.ok(!contents.includes(value), `${path} holds a dev-only credential`);
	}
}

async function addWranglerConfig(directory: string): Promise<void> {
	await writeFile(join(directory, "wrangler.jsonc"), JSON.stringify({ compatibility_date: "2026-08-24", main: "src/index.ts", name: "wrangler-worker" }));
}

test("orange dev serves a cloudflare.config.ts project with the bindings and mode it declares", { timeout: 240_000 }, async () => {
	await withProject(async (directory) => {
		await writeFile(join(directory, ".dev.vars"), "API_KEY=secret-value\n");
		const vars = { apiKey: "secret-value", features: { search: true }, greeting: "hello from staging" };
		let dev = await startOrangeDev(directory, "cloudflare.config.ts", { args: ["--env", "staging"] });
		try {
			assert.deepEqual(await (await fetch(`${dev.origin}/vars`)).json(), vars, dev.output());
			assert.deepEqual(await (await fetch(`${dev.origin}/service`)).json(), vars, dev.output());
			assert.equal(await (await fetch(`${dev.origin}/kv`)).text(), "kv value", dev.output());
			assert.equal(await (await fetch(`${dev.origin}/d1`)).text(), "d1 row", dev.output());
			assert.equal(await (await fetch(`${dev.origin}/r2`)).text(), "r2 value", dev.output());
			assert.equal(await (await fetch(`${dev.origin}/counter`)).json(), 1, dev.output());
			assert.equal(await (await fetch(`${dev.origin}/counter`)).json(), 2, dev.output());
			await waitFor("the cron schedule in the output", () => /"0 \* \* \* \*" next /.test(dev.output()), 10_000);
		} finally {
			await dev.close();
		}
		// CLOUDFLARE_ENV selects the mode when --env is not set, as in cf and Wrangler. The Durable
		// Object that `exports` declares keeps its SQLite data across restarts.
		dev = await startOrangeDev(directory, "cloudflare.config.ts", { environment: { CLOUDFLARE_ENV: "staging" } });
		try {
			assert.deepEqual(await (await fetch(`${dev.origin}/vars`)).json(), vars, dev.output());
			assert.equal(await (await fetch(`${dev.origin}/counter`)).json(), 3, dev.output());
		} finally {
			await dev.close();
		}
	});
});

test("orange dev fails with the reason when it cannot run a cloudflare.config.ts", { timeout: 120_000 }, async () => {
	const dev = (directory: string) => runOrange(directory, ["dev", "--port", "0"], "cloudflare.config.ts");

	// `cf migrate` writes this throw until the user finishes the migration.
	await withProject(async (directory) => {
		await editConfig(directory, (source) => `${source}\nthrow new Error("Migration incomplete.");\n`);
		const run = await dev(directory);
		assert.equal(run.code, 1, run.output);
		assert.match(run.output, /cloudflare\.config\.ts threw while Orange evaluated it: Migration incomplete\./);
	});

	await withProject(async (directory) => {
		await editConfig(directory, (source) =>
			source.replace(
				'Counter: exports.durableObject({ storage: "sqlite" }),',
				'Counter: exports.durableObject({ storage: "sqlite" }),\n\t\t\tOldCounter: exports.durableObject({ state: "renamed", renamedTo: "Counter" }),',
			),
		);
		const run = await dev(directory);
		assert.equal(run.code, 1, run.output);
		assert.match(run.output, /Unsupported Wrangler configuration: exports\.OldCounter is renamed\./);
	});

	// Orange cannot delete a class's storage, so a class created again would find its old objects.
	await withProject(async (directory) => {
		await editConfig(directory, (source) =>
			source
				.replace(/\n\t\t\tCOUNTER: bindings\.durableObject\([^\n]*\),/, "")
				.replace('Counter: exports.durableObject({ storage: "sqlite" })', 'Counter: exports.durableObject({ state: "deleted" })'),
		);
		const run = await dev(directory);
		assert.equal(run.code, 1, run.output);
		assert.match(
			run.output,
			/OpenOrange cannot delete the storage of a Durable Object class yet, so exports\.Counter cannot be "deleted"\. Remove exports\.Counter and its bindings instead/,
		);
	});

	await withProject(async (directory) => {
		await editConfig(directory, (source) => source.replace('compatibilityDate: "2026-08-24",', 'compatibilityDate: "2026-08-24",\n\t\tcompatibiltyFlags: [],'));
		const run = await dev(directory);
		assert.equal(run.code, 1, run.output);
		assert.match(run.output, /is not a valid Cloudflare configuration:\n.*worker: Unrecognized key: "compatibiltyFlags"/);
	});

	await withProject(
		async (directory) => {
			const run = await dev(directory);
			assert.equal(run.code, 1, run.output);
			assert.match(run.output, /OpenOrange cannot find the cf package, which .*cloudflare\.config\.ts imports\. Install it in the project/);

			// These commands do not read cloudflare.config.ts, so they say what to run instead before
			// they evaluate it, and offer no bug report for it.
			const types = await orange(["types"], directory);
			assert.equal(types.code, 1, types.output);
			assert.match(types.output, /^OpenOrange does not generate types from cloudflare\.config\.ts\. Run `cf workers types`/m);
			const prepare = await orange(["migrate", "prepare"], directory);
			assert.equal(prepare.code, 1, prepare.output);
			assert.match(prepare.output, /^OpenOrange cannot prepare a migration from cloudflare\.config\.ts yet\./m);
			for (const run of [types, prepare]) assert.doesNotMatch(run.output, /Looks like a bug/);
		},
		{ installCf: false },
	);
});

// Node.js 22.0 to 22.13 have neither of these `node:module` exports, and package.json accepts them.
// This hides both from ESM imports, as on those releases.
const hiddenModuleExports = new Set(["default", "findPackageJSON", "registerHooks"]);
const moduleShimSource = (() => {
	const names = Object.keys(nodeModule).filter((name) => !hiddenModuleExports.has(name) && /^[A-Za-z_$][\w$]*$/.test(name));
	return `import real from "node:module";\nexport default real;\nexport const { ${names.join(", ")} } = real;\n`;
})();
const moduleShimUrl = `data:text/javascript,${encodeURIComponent(moduleShimSource)}`;
const withoutNewModuleExports = `data:text/javascript,${encodeURIComponent(`import { registerHooks } from "node:module";
registerHooks({
	resolve(specifier, context, next) {
		if ((specifier === "node:module" || specifier === "module") && context.parentURL !== ${JSON.stringify(moduleShimUrl)} && context.conditions.includes("import")) {
			return { shortCircuit: true, url: ${JSON.stringify(moduleShimUrl)} };
		}
		return next(specifier, context);
	},
});`)}`;

test("orange starts on a Node.js 22 release without findPackageJSON, and a cloudflare.config.ts names the Node.js it needs", { timeout: 120_000 }, async () => {
	const nodeOptions = ["--import", withoutNewModuleExports];
	const version = await orange(["--version"], repositoryRoot, { nodeOptions });
	assert.equal(version.code, 0, version.output);
	await withProject(async (directory) => {
		const dev = await orange(["dev", "--port", "0"], directory, { nodeOptions });
		assert.equal(dev.code, 1, dev.output);
		assert.match(dev.output, /OpenOrange runs cloudflare\.config\.ts on Node\.js 22\.18 or later, as cf does\. This is Node\.js \d+\.\d+\.\d+\./);

		// Node.js 22.15 to 22.17 have both exports, but do not strip TypeScript by default.
		const node2217 = await orange(["dev", "--port", "0"], directory, {
			nodeOptions: ["--import", `data:text/javascript,${encodeURIComponent('Object.defineProperty(process.versions, "node", { value: "22.17.0" });')}`],
		});
		assert.equal(node2217.code, 1, node2217.output);
		assert.match(node2217.output, /OpenOrange runs cloudflare\.config\.ts on Node\.js 22\.18 or later, as cf does\. This is Node\.js 22\.17\.0\./);
	});
});

// The image holds no node_modules, so it runs the config that `orange deploy` evaluated. This runs
// the image's command in the build context, with an Engine on the host as the cluster.
test("orange deploy builds an image that serves a cloudflare.config.ts Worker in the deploy's mode without cf", { timeout: 240_000 }, async () => {
	await withProject(async (directory) => {
		// Outside the project, so nothing in the build context resolves the project's node_modules.
		const outside = await mkdtemp(join(tmpdir(), "open-orange-cloudflare-deploy-"));
		try {
			// Dev-only values: an R2 credential and an Access identity that the config reads from the
			// host, and a database password written in the config itself. REPLICA's dev connection
			// string has no credentials, and the runner's environment gives the real one. The greeting
			// counts the evaluations, so it shows whether the image got the config that the bundle came from.
			const devSecret = "dev-only-s3-secret-from-the-host";
			const devDatabasePassword = "dev-only-postgres-password-in-the-source";
			const devAccessEmail = "dev-only-person@example.com";
			await editConfig(directory, (source) =>
				source
					.replace(
						'bindings.r2({ name: "cloudflare-config-bucket" })',
						'bindings.r2({ name: "cloudflare-config-bucket", dev: { experimentalS3Credentials: { accessKeyId: "dev-key", secretAccessKey: process.env.DEV_S3_SECRET ?? "" } } }),\n\t\t\tPOSTGRES: bindings.hyperdrive({ id: "postgres-config-id", dev: { connectionString: "postgres://dev:dev-only-postgres-password-in-the-source@localhost:5432/app" } }),\n\t\t\tREPLICA: bindings.hyperdrive({ id: "replica-config-id", dev: { connectionString: "postgres://localhost:5432/app" } })',
					)
					.replace("\t\tenv: {", '\t\taccess: { dev: { aud: "local-app", identity: { email: process.env.DEV_ACCESS_EMAIL } } },\n\t\tenv: {')
					.replace('"hello from staging"', "`hello from staging, evaluation ${(globalThis.evaluations = (globalThis.evaluations ?? 0) + 1)}`"),
			);
			const deploy = (outdir: string) =>
				orange(["deploy", "--env", "staging", "--dry-run", "--tag", "t1", "--outdir", outdir], directory, {
					environment: {
						...Object.fromEntries(Object.keys(process.env).filter((name) => name.startsWith("RIVET")).map((name) => [name, undefined])),
						CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_REPLICA: undefined,
						DEV_ACCESS_EMAIL: devAccessEmail,
						DEV_S3_SECRET: devSecret,
					},
				});

			// A project file with the generated config's name never redirects the write.
			const sentinel = join(outside, "sentinel.json");
			await writeFile(sentinel, "sentinel\n");
			await symlink(sentinel, join(directory, "cloudflare.config.orange.json"));
			const refused = await deploy(join(outside, "refused"));
			assert.equal(refused.code, 1, refused.output);
			assert.match(refused.output, /OpenOrange writes the config it evaluated to cloudflare\.config\.orange\.json, and the project already has a file with that name\. Rename or remove it/);
			assert.doesNotMatch(refused.output, /Looks like a bug/);
			assert.equal(await readFile(sentinel, "utf8"), "sentinel\n");
			await rm(join(directory, "cloudflare.config.orange.json"));

			const outdir = join(outside, "out");
			const deployed = await deploy(outdir);
			assert.equal(deployed.code, 0, deployed.output);
			const workerContext = join(outdir, "context", "worker");
			await assertNotInContext(workerContext, [devSecret, devDatabasePassword, devAccessEmail]);

			const dockerfile = await readFile(join(outdir, "Dockerfile"), "utf8");
			const command: unknown = JSON.parse(/^CMD (.+)$/m.exec(dockerfile)?.[1] ?? "null");
			assert.ok(Array.isArray(command) && command[0] === "orange" && command.includes("cloudflare.config.orange.json"), dockerfile);
			const engine = await startStandaloneEngine();
			try {
				// The runner's environment gives the deployed Hyperdrive connection string. The second
				// runner also has CLOUDFLARE_ENV, which must not change the Worker it runs.
				const runners: NodeJS.ProcessEnv[] = [{}, { CLOUDFLARE_ENV: "staging" }];
				for (const [index, runnerEnvironment] of runners.entries()) {
					const port = await freePort();
					const serve: ChildProcess = spawn(process.execPath, ["--import", tsxLoader, cliEntrypoint, ...command.slice(1).map(String)], {
						cwd: workerContext,
						env: {
							...process.env,
							...runnerEnvironment,
							CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_POSTGRES: "postgres://runner:runner-password@db.internal:5432/app",
							CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_REPLICA: "postgres://runner:runner-password@replica.internal:5432/app",
							PORT: String(port),
							RIVET_ENDPOINT: engine.endpoint,
						},
						stdio: ["ignore", "pipe", "pipe"],
					});
					const output = collectOutput(serve);
					try {
						await waitFor("orange serve to listen", () => output().includes("orange serve listening on") || serve.exitCode !== null, 60_000);
						assert.equal(serve.exitCode, null, output());
						const vars = await fetch(`http://127.0.0.1:${port}/vars`);
						assert.deepEqual(await vars.json(), { features: { search: true }, greeting: "hello from staging, evaluation 1" }, output());
						const counter = await fetch(`http://127.0.0.1:${port}/counter`);
						assert.equal(counter.status, 200, output());
						assert.equal(await counter.json(), index + 1, output());
					} finally {
						serve.kill("SIGTERM");
						await exited(serve);
					}
				}
			} finally {
				await engine.stop();
			}
		} finally {
			await rm(outside, { force: true, recursive: true });
		}
	});
});

// Only the file that `orange deploy` writes ignores CLOUDFLARE_ENV, not any file with its name.
test("a Wrangler config of your own named cloudflare.config.orange.json takes its environment from CLOUDFLARE_ENV", { timeout: 120_000 }, async () => {
	await withProject(async (directory) => {
		await writeFile(
			join(directory, "cloudflare.config.orange.json"),
			JSON.stringify({
				compatibility_date: "2026-08-24",
				env: { staging: { vars: { GREETING: "hello from staging" } } },
				main: "src/index.ts",
				name: "wrangler-worker",
				vars: { GREETING: "hello" },
			}),
		);
		const dev = await startOrangeDev(directory, "cloudflare.config.orange.json", { environment: { CLOUDFLARE_ENV: "staging" } });
		try {
			assert.deepEqual(await (await fetch(`${dev.origin}/vars`)).json(), { greeting: "hello from staging" }, dev.output());
		} finally {
			await dev.close();
		}
	});
});

// A project that keeps both configs could switch configs, and Durable Object storage, when Orange
// changes which one it picks. So Orange picks neither.
test("with a cloudflare.config.ts and a wrangler.jsonc, doctor, dev, and deploy ask for --config", { timeout: 240_000 }, async () => {
	await withProject(async (directory) => {
		await addWranglerConfig(directory);
		const refusal =
			/OpenOrange found both cloudflare\.config\.ts and wrangler\.jsonc in .*, and does not pick one\. Pass --config cloudflare\.config\.ts or --config wrangler\.jsonc\./;
		const doctor = await orange(["doctor", "--port", "0", "--json"], directory, { environment: { HOME: join(directory, ".home") } });
		assert.equal(doctor.code, 1, doctor.output);
		const config = doctor.stdout
			.trim()
			.split("\n")
			.map((line): unknown => JSON.parse(line))
			.filter(isRecord)
			.find((event) => event.id === "config");
		assert.equal(config?.status, "fail", doctor.output);
		assert.match(String(config?.detail), refusal);
		for (const args of [["dev", "--port", "0"], ["deploy", "--dry-run", "--outdir", join(directory, "..", "out")]]) {
			const run = await orange(args, directory);
			assert.equal(run.code, 1, run.output);
			assert.match(run.output, refusal);
			assert.doesNotMatch(run.output, /Looks like a bug/);
		}
		const chosen = await orange(["doctor", "--config", "wrangler.jsonc", "--port", "0", "--json"], directory, {
			environment: { HOME: join(directory, ".home") },
		});
		assert.match(chosen.stdout, /"detail":"wrangler\.jsonc · wrangler-worker","id":"config","status":"ok"/, chosen.output);
	});
});

// Without --config, Orange runs the cloudflare.config.ts in the working directory, as cf does.
test("orange doctor checks the cloudflare.config.ts in the working directory", { timeout: 120_000 }, async () => {
	await withProject(async (directory) => {
		await writeFile(join(directory, ".dev.vars"), "API_KEY=secret-value\n");
		const events = await doctorEvents(directory);
		assert.deepEqual(events.find((event) => event.id === "config"), {
			detail: "cloudflare.config.ts · cloudflare-config",
			id: "config",
			status: "ok",
			title: "Config",
			type: "check",
		});
		assert.deepEqual(
			events
				.filter((event) => event.type === "binding")
				.map((event) => [event.name, event.status])
				.sort(),
			[
				["BUCKET", "pluggable"],
				["CACHE", "local"],
				["COUNTER", "local"],
				["DB", "local"],
				["SELF", "local"],
			],
		);
		// The class that `exports` declares, which orange migrate prepare cannot read from this config.
		const classes = events.filter((event) => event.type === "durable_object_class");
		assert.deepEqual(
			classes.map((event) => [event.name, event.storage, event.migratable]),
			[["Counter", "sqlite", false]],
		);
		assert.match(String(classes[0]?.hint), /^OpenOrange cannot prepare a migration from cloudflare\.config\.ts yet\./);
	});
});

// The sandbox fixture Worker, as Cloudflare's Sandbox guide writes it, with its class and container in
// cloudflare.config.ts. The default local provider runs the sandbox, so this needs no Docker.
const sandboxWorker = fileURLToPath(new URL("../fixtures/sandbox/worker.js", import.meta.url));

function sandboxConfig(dockerfile: string): string {
	return `import { bindings, defineConfig, defineContainer, exports } from "cf/config";

const sandbox = defineContainer({
	name: "sandbox",
	image: { dockerfile: ${dockerfile}, buildContext: ".", buildVars: { PRIVATE_REGISTRY_TOKEN: process.env.REGISTRY_TOKEN ?? "" } },
});

export default defineConfig({
	worker: {
		name: "cloudflare-config-sandbox",
		entrypoint: "./worker.js",
		compatibilityDate: "2026-09-03",
		compatibilityFlags: ["nodejs_compat"],
		env: { Sandbox: bindings.durableObject({ worker: "cloudflare-config-sandbox", exportName: "Sandbox" }) },
		exports: { Sandbox: exports.durableObject({ storage: "sqlite", container: sandbox }) },
	},
	containers: [sandbox],
});
`;
}

test("a Sandbox class that cloudflare.config.ts links to a container runs commands, and deploys with its Dockerfile", { timeout: 240_000 }, async () => {
	await withProject(async (directory) => {
		const outside = await mkdtemp(join(tmpdir(), "open-orange-cloudflare-sandbox-"));
		try {
			await cp(sandboxWorker, join(directory, "worker.js"));
			await writeFile(join(directory, "Dockerfile"), "FROM docker.io/cloudflare/sandbox:0.4.18\n");
			// An absolute path, which the config's own directory gives.
			await writeFile(join(directory, "cloudflare.config.ts"), sandboxConfig('`${import.meta.dirname}/Dockerfile`'));
			const dev = await startOrangeDev(directory, "cloudflare.config.ts", { environment: { ORANGE_SANDBOX_DIR: join(outside, "sandboxes") } });
			try {
				const response = await fetch(`${dev.origin}/exec?cmd=${encodeURIComponent("echo from-the-sandbox")}`);
				const result: unknown = await response.json();
				assert.ok(isRecord(result) && result.stdout === "from-the-sandbox\n", `${JSON.stringify(result)}\n${dev.output()}`);
			} finally {
				await dev.close();
			}

			// A container build variable that the config reads from the host. Orange builds no
			// container, so the image needs none.
			const registryToken = "container-build-token-from-the-host";
			const deploy = (outdir: string) =>
				orange(["deploy", "--dry-run", "--tag", "t1", "--outdir", outdir], directory, {
					environment: {
						...Object.fromEntries(Object.keys(process.env).filter((name) => name.startsWith("RIVET")).map((name) => [name, undefined])),
						REGISTRY_TOKEN: registryToken,
					},
				});
			const outdir = join(outside, "out");
			const deployed = await deploy(outdir);
			assert.equal(deployed.code, 0, deployed.output);
			await assertNotInContext(join(outdir, "context", "worker"), [registryToken]);
			// The image has the project's copy of the Dockerfile, not the host's.
			await rm(join(directory, "Dockerfile"));
			const workerContext = join(outdir, "context", "worker");
			const imageDoctor = await orange(
				["doctor", "--config", "cloudflare.config.orange.json", "--port", "0", "--json"],
				workerContext,
				{ environment: { HOME: join(outside, "home") } },
			);
			const events = imageDoctor.stdout.trim().split("\n").map((line): unknown => JSON.parse(line)).filter(isRecord);
			assert.equal(events.find((event) => event.id === "config")?.status, "ok", imageDoctor.output);
			assert.equal(events.find((event) => event.id === "sandbox")?.status, "ok", imageDoctor.output);

			// A Dockerfile that the image would not have: outside the project, at a path or through a
			// symlink, or in a directory that orange deploy leaves out.
			await writeFile(join(outside, "Dockerfile"), "FROM docker.io/cloudflare/sandbox:0.4.18\n");
			await symlink(join(outside, "Dockerfile"), join(directory, "Dockerfile"));
			await mkdir(join(directory, ".wrangler"));
			await writeFile(join(directory, ".wrangler", "Dockerfile"), "FROM docker.io/cloudflare/sandbox:0.4.18\n");
			const refusals: [string, RegExp][] = [
				[JSON.stringify(join(outside, "Dockerfile")), /OpenOrange copies only the project into the image, so containers\[0\]'s Dockerfile .* must be inside .*\. Move it into the project\./],
				['"./Dockerfile"', /OpenOrange copies only the project into the image, so containers\[0\]'s Dockerfile .* must be inside .*\. Move it into the project\./],
				['"./.wrangler/Dockerfile"', /OpenOrange did not copy containers\[0\]'s Dockerfile .*\.wrangler\/Dockerfile into the image/],
			];
			for (const [index, [dockerfile, message]] of refusals.entries()) {
				await writeFile(join(directory, "cloudflare.config.ts"), sandboxConfig(dockerfile));
				const refused = await deploy(join(outside, `refused-${index}`));
				assert.equal(refused.code, 1, refused.output);
				assert.match(refused.output, message);
				assert.doesNotMatch(refused.output, /Looks like a bug/);
			}
		} finally {
			await rm(outside, { force: true, recursive: true });
		}
	});
});
