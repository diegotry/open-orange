import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { type AdditionalModuleSearch, findAdditionalModules } from "../build/additional-modules.js";
import { bundleWorker, isUserBuildFailure, type ModuleRule } from "../build/bundle-worker.js";
import { lockfileOverrides, withoutRootDependencies } from "../build/image-lockfile.js";
import { unresolvedRuntimeModules } from "../build/rewrite-module-imports.js";
import { ExpectedFailure } from "../cli/issue-report.js";
import { customBuildDoneVariable } from "../commands/serve.js";

// The Docker build context of a deploy: a Dockerfile, the Worker project, and the running Orange.

// Local state and secrets never enter the image. `.dev.vars` and `.env` files hold local secrets.
const excludedNames = new Set([".git", ".open-orange", ".rivet", ".wrangler", "node_modules"]);
export const isLocalSecretsFile = (name: string): boolean =>
	name.startsWith(".dev.vars") || name === ".env" || name.startsWith(".env.");
const isExcluded = (name: string): boolean => excludedNames.has(name) || isLocalSecretsFile(name);

const orangeContext = "orange";

// `orange serve` listens on PORT. A self-hosted container publishes it.
export const imagePort = 8080;

export interface BuildContext {
	contextDirectory: string;
	dockerfilePath: string;
}

// Writes `<directory>/Dockerfile` and `<directory>/context`, which hold the
// Worker project and the running Orange.
export async function writeBuildContext(
	projectRoot: string,
	directory: string,
	image: Omit<DockerfileOptions, "packageManager">,
	worker: {
		additionalModules?: AdditionalModuleSearch;
		configPath?: string | undefined;
		entrypoint: string | undefined;
		moduleRules: readonly ModuleRule[];
		preserveFileNames: boolean;
		usesWorkerLoader: boolean;
		warn(message: string): void;
	},
	excludedPaths: ReadonlySet<string>,
): Promise<BuildContext> {
	const contextDirectory = join(directory, "context");
	const dockerfilePath = join(directory, "Dockerfile");
	// A second run replaces Orange's own output and nothing else.
	const foreign = existsSync(directory)
		? (await readdir(directory)).filter(
				(entry) => entry !== "context" && !(entry === "Dockerfile" && isGeneratedDockerfile(dockerfilePath)),
			)
		: [];
	if (foreign.length > 0) {
		throw new ExpectedFailure(
			`--outdir ${directory} holds files that orange deploy did not write: ${foreign.join(", ")}. Pass an empty or new directory.`,
		);
	}
	await rm(dockerfilePath, { force: true });
	await rm(contextDirectory, { force: true, recursive: true });
	await mkdir(contextDirectory, { recursive: true });
	// `main` can sit outside the project, as in `../worker/src/index.ts`. The image then keeps the
	// project and the entrypoint where they are relative to each other, below their common parent,
	// so the config's `main` still names the bundle. `find_additional_modules` searches from the
	// entrypoint's directory or `base_dir`, which can be outside the project too.
	const moduleRoot = worker.additionalModules?.root;
	const imageRoot = commonParent(projectRoot, [
		...(worker.entrypoint === undefined ? [] : [worker.entrypoint]),
		...(moduleRoot === undefined ? [] : [moduleRoot]),
	]);
	const projectInImage = relative(imageRoot, projectRoot);
	const workerContext = join(contextDirectory, "worker");
	const projectContext = join(workerContext, projectInImage);
	// The output directory can be inside the project, so entries are copied one
	// by one and the output directory itself is skipped.
	const copied = (source: string): boolean =>
		source !== directory && !isExcluded(basename(source)) && !excludedPaths.has(resolve(source));
	for (const entry of await readdir(projectRoot)) {
		if (!copied(join(projectRoot, entry))) continue;
		await cp(join(projectRoot, entry), join(projectContext, entry), {
			filter: copied,
			recursive: true,
		});
	}
	await writeRuntimePackageJson(projectRoot, projectContext);
	const additionalModules =
		worker.additionalModules === undefined
			? []
			: await findAdditionalModules(worker.additionalModules, [
					...(worker.entrypoint === undefined ? [] : [worker.entrypoint]),
					...(worker.configPath === undefined ? [] : [worker.configPath]),
				]);
	// `orange serve` finds these again in the image, in the same place, so a search root outside
	// the project needs its files copied. One inside the project was copied with it.
	if (worker.additionalModules !== undefined && !isInside(projectRoot, worker.additionalModules.root)) {
		for (const module of additionalModules) {
			const target = join(workerContext, relative(imageRoot, module.path));
			await mkdir(dirname(target), { recursive: true });
			await cp(module.path, target);
		}
	}
	// Packages resolve here, where they are installed. `workspace:` and `file:../` dependencies would
	// not resolve inside the image, which holds only this directory.
	// Without a bundle, the image cannot tell what the Worker imports, so it keeps every package.
	let usesSandbox = true;
	if (worker.entrypoint !== undefined) {
		const outputPath = join(workerContext, relative(imageRoot, worker.entrypoint));
		// The bundle writes each rule module next to itself, so `/bundle` in the image lists it.
		const bundle = await bundleWorker({
			additionalModules,
			entrypoint: worker.entrypoint,
			moduleRewrites: unresolvedRuntimeModules(),
			moduleRules: worker.moduleRules,
			outputPath,
			packagesOnly: true,
			preserveFileNames: worker.preserveFileNames,
		}).catch((error: unknown) => {
			// esbuild names the file and line, such as a syntax error in the Worker.
			throw isUserBuildFailure(error) ? new ExpectedFailure(error.message) : error;
		});
		for (const warning of bundle.warnings) worker.warn(warning);
		// The bundle keeps `@cloudflare/sandbox` as an import, which `orange serve` resolves.
		usesSandbox = (await readFile(outputPath, "utf8")).includes('"@cloudflare/sandbox"');
	}
	const { packageManager } = await copyRunningOrange(
		contextDirectory,
		imageOnlyWhenUsed({ usesSandbox, usesWorkerLoader: worker.usesWorkerLoader }),
	);
	await writeFile(
		dockerfilePath,
		dockerfile({ ...image, packageManager, projectDirectory: projectInImage.split(sep).join("/") }),
	);
	return { contextDirectory, dockerfilePath };
}

const generatedDockerfileHeader = "# Generated by orange deploy.";

function isGeneratedDockerfile(path: string): boolean {
	return readFileSync(path, "utf8").startsWith(generatedDockerfileHeader);
}

// The nearest directory that holds the project and each of the paths.
function commonParent(projectRoot: string, paths: readonly string[]): string {
	let parent = projectRoot;
	while (!paths.every((path) => isInside(parent, path)) && dirname(parent) !== parent) parent = dirname(parent);
	return parent;
}

export function isInside(root: string, path: string): boolean {
	const fromRoot = relative(root, path);
	return fromRoot === "" || (!fromRoot.startsWith("..") && !isAbsolute(fromRoot));
}

// The image installs only runtime dependencies. Development dependencies such as
// `workspace:` links cannot resolve outside the project.
async function writeRuntimePackageJson(projectRoot: string, workerDirectory: string): Promise<void> {
	const path = join(projectRoot, "package.json");
	if (!existsSync(path)) return;
	const manifest: unknown = JSON.parse(await readFile(path, "utf8"));
	const record = typeof manifest === "object" && manifest !== null ? manifest : {};
	await writeFile(
		join(workerDirectory, "package.json"),
		`${JSON.stringify(
			{
				private: true,
				type: Reflect.get(record, "type") ?? "module",
			},
			null,
			2,
		)}\n`,
	);
}

// The image runs the same Orange as this command, so a deploy never depends on
// what the registry has under this version. Its dependencies install from the
// lockfile that the build of this Orange wrote, so the image build resolves
// nothing and gets the tree that this Orange was tested with.
// agentOS (with googleapis, about 400 MB) and the sandbox providers load only when a Worker uses
// them, so an image for a Worker that does not leaves them out.
function imageOnlyWhenUsed(uses: { usesSandbox: boolean; usesWorkerLoader: boolean }): ReadonlySet<string> {
	const omitted = new Set<string>();
	if (!uses.usesSandbox) omitted.add("@rivet-dev/sandbox-adapter");
	if (!uses.usesSandbox && !uses.usesWorkerLoader) omitted.add("@rivet-dev/agentos");
	return omitted;
}

async function copyRunningOrange(
	contextDirectory: string,
	omitted: ReadonlySet<string>,
): Promise<{ packageManager: string }> {
	const file = fileURLToPath(import.meta.url);
	const packageRoot = orangePackageRoot(dirname(file));
	const orangeDirectory = join(contextDirectory, orangeContext);
	// Running from TypeScript means a source checkout, so Orange is built from that source,
	// straight into the image. The checkout's own `dist` is never read: another build or deploy
	// in the same checkout can delete parts of it while this copies. Otherwise the running
	// `dist` is copied as it is.
	const fromSource = file.endsWith(".ts");
	const dist = fromSource ? join(orangeDirectory, "dist") : join(packageRoot, "dist");
	if (fromSource) {
		const code = await run("pnpm", ["run", "build", dist], packageRoot);
		if (code !== 0) throw new Error(`pnpm run build failed for open-orange at ${packageRoot}`);
	}
	const lockfile = join(dist, "image", "pnpm-lock.yaml");
	if (!existsSync(lockfile)) {
		throw new Error(`orange deploy found no dependency lockfile at ${lockfile}. Rebuild open-orange.`);
	}
	const manifest: unknown = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
	const record = typeof manifest === "object" && manifest !== null ? manifest : {};
	const lockfileText = await readFile(lockfile, "utf8");
	const overrides = lockfileOverrides(lockfileText);
	await mkdir(orangeDirectory, { recursive: true });
	await writeFile(
		join(orangeDirectory, "package.json"),
		`${JSON.stringify(
			{
				...Object.fromEntries(
					["name", "version", "type", "packageManager"].map((key) => [key, Reflect.get(record, key)]),
				),
				dependencies: Object.fromEntries(
					Object.entries(Reflect.get(record, "dependencies") ?? {}).filter(([name]) => !omitted.has(name)),
				),
				pnpm: {
					// The frozen install needs the same overrides that the lockfile was resolved with.
					...(Object.keys(overrides).length > 0 ? { overrides } : {}),
					// The image is linux/amd64 on glibc, so other native builds stay out.
					supportedArchitectures: { cpu: ["x64"], libc: ["glibc"], os: ["linux"] },
				},
			},
			null,
			2,
		)}\n`,
	);
	await writeFile(
		join(orangeDirectory, "pnpm-lock.yaml"),
		withoutRootDependencies(lockfileText, omitted),
	);
	if (!fromSource) await cp(dist, join(orangeDirectory, "dist"), { recursive: true });
	const packageManager = Reflect.get(record, "packageManager");
	if (typeof packageManager !== "string" || !packageManager.startsWith("pnpm@")) {
		throw new Error(`open-orange at ${packageRoot} does not name its pnpm version in packageManager`);
	}
	return { packageManager };
}

function orangePackageRoot(directory: string): string {
	for (let current = directory; ; current = dirname(current)) {
		const manifest = join(current, "package.json");
		if (existsSync(manifest) && readPackageName(manifest) === "open-orange") return current;
		if (dirname(current) === current) {
			throw new Error(`orange deploy found no open-orange package.json above ${directory}`);
		}
	}
}

function readPackageName(manifestPath: string): unknown {
	const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
	return typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "name") : undefined;
}

export interface DockerfileOptions {
	// `orange deploy` ran the Worker's custom build, so `orange serve` does not refuse its config.
	builtOnHost?: boolean;
	configPath?: string;
	environment?: string;
	// The pnpm that wrote the lockfile, such as `pnpm@10.34.9`.
	packageManager: string;
	// The project's place below /app, when `main` is outside the project. Empty otherwise.
	projectDirectory?: string;
}

function dockerfile(options: DockerfileOptions): string {
	const command = [
		"orange",
		"serve",
		...(options.configPath === undefined ? [] : ["--config", options.configPath]),
		...(options.environment === undefined ? [] : ["--env", options.environment]),
	];
	return [
		generatedDockerfileHeader,
		"FROM node:24-slim AS orange",
		"WORKDIR /orange",
		// The dependency layer stays cached until Orange's dependencies change.
		`COPY ${orangeContext}/package.json ${orangeContext}/pnpm-lock.yaml ./`,
		// npm times out and retries a stalled download. Corepack waits forever.
		`RUN npm install --global --no-audit --no-fund ${options.packageManager}`,
		"RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile --prod --ignore-scripts",
		`COPY ${orangeContext}/dist ./dist`,
		"",
		"FROM node:24-slim",
		"COPY --from=orange /orange /orange",
		"RUN ln -s /orange/dist/bin.js /usr/local/bin/orange",
		"WORKDIR /app",
		"COPY worker/ /app/",
		...(options.projectDirectory === undefined || options.projectDirectory === ""
			? []
			: [`WORKDIR ${posix.join("/app", options.projectDirectory)}`]),
		`ENV NODE_ENV=production PORT=${imagePort}`,
		...(options.builtOnHost === true ? [`ENV ${customBuildDoneVariable}=1`] : []),
		`EXPOSE ${imagePort}`,
		`CMD ${JSON.stringify(command)}`,
		"",
	].join("\n");
}

function run(command: string, args: readonly string[], cwd: string): Promise<number> {
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(command, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
		child.once("error", rejectRun);
		child.once("exit", (code) => resolveRun(code ?? 1));
	});
}
