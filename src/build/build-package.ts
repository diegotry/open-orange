import { randomBytes } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build, type Plugin } from "esbuild";

import { imageLockfile } from "./image-lockfile.js";
import {
	runtimeModuleArtifacts,
	runtimeModuleEntrypoints,
} from "./rewrite-module-imports.js";

// Node.js 22 lacks URLPattern. Bundling the small polyfill keeps the runtime
// modules free of package imports, like the node: built-ins they replace.
const bundleUrlPatternPolyfill: Plugin = {
	name: "bundle-urlpattern-polyfill",
	setup(build) {
		build.onResolve({ filter: /^urlpattern-polyfill$/ }, () => ({
			path: fileURLToPath(import.meta.resolve("urlpattern-polyfill")),
		}));
	},
};

// The agentOS Worker Loader backend runs the dynamic Worker child inside a VM
// with no node_modules, so this build bundles every package. The runtime
// modules share chunks with the child, as in `dist/runtime`.
export async function buildWorkerLoaderVmBundle(
	outputDirectory: string,
): Promise<void> {
	await rm(outputDirectory, { force: true, recursive: true });
	await build({
		// Bundled CommonJS packages such as undici require Node.js built-ins.
		banner: {
			js: 'import { createRequire as __openOrangeCreateRequire } from "node:module";\nconst require = __openOrangeCreateRequire(import.meta.url);',
		},
		bundle: true,
		chunkNames: "chunks/[name]-[hash]",
		entryPoints: {
			...Object.fromEntries(
				Object.entries(runtimeModuleEntrypoints).map(([name, source]) => [
					name,
					resolve(source),
				]),
			),
			// The VM's node:http cannot serve the host shim's Server subclass.
			"node-http": resolve(
				"packages/runtime-node/src/bindings/worker-loader/vm-http.ts",
			),
			"worker-loader-child": resolve(
				"packages/runtime-node/src/bindings/worker-loader/child.ts",
			),
		},
		// The child never boots an agentOS VM itself.
		external: ["@rivet-dev/agentos"],
		format: "esm",
		inject: [
			resolve("packages/runtime-node/src/bindings/worker-loader/vm-shims.ts"),
		],
		legalComments: "none",
		logLevel: "silent",
		outExtension: { ".js": ".mjs" },
		outdir: outputDirectory,
		platform: "node",
		splitting: true,
		target: "node22",
	});
	const manifest = Object.fromEntries(
		Object.entries(runtimeModuleArtifacts).map(([specifier, artifact]) => [
			specifier,
			`${artifact}.mjs`,
		]),
	);
	await writeFile(
		join(outputDirectory, "manifest.json"),
		`${JSON.stringify(manifest, null, "\t")}\n`,
	);
}

// The CLI files of the last build in an output directory, so the next build removes only those.
const cliFilesManifest = "cli-files.json";

async function previousCliFiles(manifestPath: string): Promise<string[]> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(manifestPath, "utf8"));
	} catch {
		return [];
	}
	// Only names directly in the output directory, as the CLI build writes them.
	return Array.isArray(parsed) ? parsed.filter((file): file is string => typeof file === "string" && /^[^/\\]+\.js$/.test(file)) : [];
}

// Writes a new file next to `path`, then renames it over `path`. A rename replaces a link at `path`
// instead of writing to what it points at.
async function writeFileAtomically(path: string, text: string): Promise<void> {
	const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	await writeFile(temporary, text, { flag: "wx" });
	try {
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
}

export async function buildPackage(directory = "dist"): Promise<void> {
	const outputDirectory = resolve(directory);
	const cliOutput = join(outputDirectory, "bin.js");
	await mkdir(join(outputDirectory, "runtime"), { recursive: true });
	await mkdir(join(outputDirectory, "image"), { recursive: true });
	const [cli] = await Promise.all([
		// Each command loads its module when it runs, so `orange --version` and `--help` stay fast.
		// The chunks sit next to bin.js, because modules find `runtime/` and `d1-cloudflare-worker.js`
		// relative to their own URL.
		build({
			banner: { js: "#!/usr/bin/env node" },
			bundle: true,
			chunkNames: "[name]-[hash]",
			entryPoints: { bin: resolve("src/bin.ts") },
			format: "esm",
			legalComments: "none",
			logLevel: "silent",
			metafile: true,
			outdir: outputDirectory,
			packages: "external",
			platform: "node",
			splitting: true,
			target: "node24",
		}),
		// The runner and the runtime modules share chunks, so a Worker and the
		// runtime see one instance of each class and stub registry.
		build({
			bundle: true,
			chunkNames: "chunks/[name]-[hash]",
			entryPoints: {
				...Object.fromEntries(
					Object.entries(runtimeModuleEntrypoints).map(([name, source]) => [
						name,
						resolve(source),
					]),
				),
				runner: resolve("packages/runtime-node/src/runner.ts"),
			},
			format: "esm",
			legalComments: "none",
			logLevel: "silent",
			outdir: join(outputDirectory, "runtime"),
			packages: "external",
			platform: "node",
			plugins: [bundleUrlPatternPolyfill],
			splitting: true,
			target: "node24",
		}),
		buildWorkerLoaderVmBundle(join(outputDirectory, "runtime", "worker-loader-vm")),
		writeFile(
			join(outputDirectory, "image", "pnpm-lock.yaml"),
			imageLockfile(await readFile(resolve("pnpm-lock.yaml"), "utf8")),
		),
	]);
	// A chunk of an earlier build would otherwise ship in the package. Only files that the previous
	// build recorded go, so files that someone else put in the directory stay.
	const cliFiles = Object.keys(cli.metafile.outputs).map((path) => relative(outputDirectory, resolve(path)));
	const manifestPath = join(outputDirectory, cliFilesManifest);
	// Read and written only as a file of this directory, never through a link to another file.
	if ((await lstat(manifestPath).catch(() => undefined))?.isSymbolicLink() === true) {
		throw new Error(`${manifestPath} is a symlink. Remove it, then build again.`);
	}
	for (const file of await previousCliFiles(manifestPath)) {
		if (!cliFiles.includes(file)) await rm(join(outputDirectory, file), { force: true });
	}
	await writeFileAtomically(manifestPath, `${JSON.stringify(cliFiles.sort(), null, "\t")}\n`);
	// `orange migrate prepare` imports this file into the Worker it generates, from next to the CLI.
	await copyFile(resolve("src/commands/d1-cloudflare-worker.js"), join(outputDirectory, "d1-cloudflare-worker.js"));
	await chmod(cliOutput, 0o755);
}

// `pnpm build <directory>` builds somewhere other than `dist`, as a source-checkout deploy does.
if (process.argv[1] === new URL(import.meta.url).pathname) {
	await buildPackage(process.argv[2]);
}
