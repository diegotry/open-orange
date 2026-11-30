import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { ExpectedFailure } from "../cli/issue-report.js";
import { isRecord } from "../unknown-values.js";

// The config file of Cloudflare's `cf` CLI: https://developers.cloudflare.com/cf/projects/cloudflare-config/
export const cloudflareConfigFileName = "cloudflare.config.ts";

const wranglerConfigFileNames = ["wrangler.json", "wrangler.jsonc", "wrangler.toml"];

// Where an image keeps the Wrangler config that `orange deploy` evaluated from cloudflare.config.ts.
export const evaluatedCloudflareConfigFileName = "cloudflare.config.orange.json";

// The key that marks that config. Orange removes it before Wrangler reads the config.
const generatedConfigMarker = "openOrangeGeneratedFrom";

/**
 * The config at `path` without its marker when `orange deploy` generated it, or undefined for any
 * other file, which Orange reads as an ordinary Wrangler config.
 */
export function readGeneratedCloudflareConfig(path: string): Record<string, unknown> | undefined {
	if (extname(path) !== ".json" || !existsSync(path)) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || parsed[generatedConfigMarker] !== cloudflareConfigFileName) return undefined;
	const { [generatedConfigMarker]: _marker, ...raw } = parsed;
	return raw;
}

// Build settings of a cf project that builds with Wrangler, such as its assets directory.
const wranglerBuildConfigFileName = "wrangler.config.ts";

// Wrangler reads only JSON and TOML, so a script config is a cloudflare.config.ts.
export function isCloudflareConfigPath(path: string): boolean {
	return [".js", ".mjs", ".mts", ".ts"].includes(extname(path));
}

/**
 * The cloudflare.config.ts that a command runs: the `--config` path when it is one, or the file in
 * `directory`, where cf reads it. With a Wrangler config beside it and no `--config`, Orange picks
 * neither, so a project never switches configs, and Durable Object storage, when Orange changes.
 */
export function findCloudflareConfig(configPath: string | undefined, directory: string): string | undefined {
	if (configPath !== undefined) return isCloudflareConfigPath(configPath) ? resolve(configPath) : undefined;
	const path = join(directory, cloudflareConfigFileName);
	if (!existsSync(path)) return undefined;
	const wranglerConfigs = wranglerConfigFileNames.filter((name) => existsSync(join(directory, name)));
	if (wranglerConfigs.length > 0) {
		throw new ExpectedFailure(
			`OpenOrange found both ${cloudflareConfigFileName} and ${wranglerConfigs.join(", ")} in ${directory}, and does not pick one. Pass --config ${cloudflareConfigFileName} or --config ${wranglerConfigs[0]}.`,
		);
	}
	return path;
}

interface CloudflareConfigApi {
	convertToWranglerConfig(config: unknown): unknown;
	loadAndParseConfig(
		path: string,
		context: { isPreview: boolean; mode: string | undefined },
	): Promise<{ result: { success: true; data: unknown } | { success: false; error: { issues: readonly ZodIssue[] } } }>;
}

interface ZodIssue {
	message: string;
	path: readonly PropertyKey[];
}

// cf's loader imports a TypeScript file, which Node.js 22.18 and 23.6 are the first to strip by
// default, and needs `registerHooks`. Node.js 22.15 to 22.17 have the hooks but not the stripping.
function stripsTypeScript(version: string): boolean {
	const [major = 0, minor = 0] = version.split(".").map(Number);
	return major > 23 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
}

// Orange runs on any Node.js 22, so it reads these exports only for a cloudflare.config.ts. A static
// import would stop the CLI from starting.
async function findPackageJsonApi(): Promise<typeof import("node:module").findPackageJSON> {
	const { findPackageJSON, registerHooks } = await import("node:module");
	if (!stripsTypeScript(process.versions.node) || typeof findPackageJSON !== "function" || typeof registerHooks !== "function") {
		throw new Error(
			`OpenOrange runs cloudflare.config.ts on Node.js 22.18 or later, as cf does. This is Node.js ${process.versions.node}. Upgrade Node.js, or run Orange with --config wrangler.jsonc.`,
		);
	}
	return findPackageJSON;
}

// `cf/config` re-exports `@cloudflare/config`, which also holds Cloudflare's own loader and its
// conversion to Wrangler's config, so Orange evaluates the file with the cf release the project has.
async function loadCloudflareConfigApi(configPath: string): Promise<CloudflareConfigApi> {
	const findPackageJSON = await findPackageJsonApi();
	const projectRequire = createRequire(join(dirname(configPath), "package.json"));
	let cfManifestPath: string;
	try {
		cfManifestPath = projectRequire.resolve("cf/package.json");
	} catch {
		throw new Error(
			`OpenOrange cannot find the cf package, which ${configPath} imports. Install it in the project with \`npm install --save-dev cf\` or your package manager, then run the command again.`,
		);
	}
	const manifestPath = findPackageJSON("@cloudflare/config", pathToFileURL(cfManifestPath));
	const manifest: unknown = manifestPath === undefined ? undefined : JSON.parse(readFileSync(manifestPath, "utf8"));
	const exported = isRecord(manifest) && isRecord(manifest.exports) ? manifest.exports["."] : undefined;
	const entry = isRecord(exported) && typeof exported.import === "string" ? exported.import : undefined;
	const api: unknown = manifestPath === undefined || entry === undefined ? undefined : await import(pathToFileURL(join(dirname(manifestPath), entry)).href);
	if (
		!isRecord(api) ||
		typeof api.loadAndParseConfig !== "function" ||
		typeof api.convertToWranglerConfig !== "function"
	) {
		throw new Error(
			`OpenOrange cannot load ${configPath} with the cf package at ${dirname(cfManifestPath)}. Install a cf 1.0 release in the project.`,
		);
	}
	return api as unknown as CloudflareConfigApi;
}

function formatIssue(issue: ZodIssue): string {
	const path = issue.path.filter((key) => typeof key !== "symbol").map(String).join(".");
	return `  - ${path === "" ? "" : `${path}: `}${issue.message}`;
}

/**
 * Evaluates a cloudflare.config.ts, as cf does with `--mode <mode>`, and returns the Worker as a
 * Wrangler raw config. Its paths are relative to the config's directory, as in a wrangler.json there.
 */
export async function readCloudflareConfig(configPath: string, mode: string | undefined): Promise<Record<string, unknown>> {
	if (!existsSync(configPath)) {
		throw new Error(`OpenOrange cannot find ${configPath}`);
	}
	if (existsSync(join(dirname(configPath), wranglerBuildConfigFileName))) {
		throw new Error(
			`OpenOrange does not read ${wranglerBuildConfigFileName} yet. Move its build settings into a wrangler.jsonc and run Orange with --config wrangler.jsonc.`,
		);
	}
	const api = await loadCloudflareConfigApi(configPath);
	let loaded: Awaited<ReturnType<CloudflareConfigApi["loadAndParseConfig"]>>;
	try {
		loaded = await api.loadAndParseConfig(configPath, { isPreview: false, mode });
	} catch (error: unknown) {
		throw new Error(`${configPath} threw while Orange evaluated it: ${error instanceof Error ? error.message : String(error)}`, {
			cause: error,
		});
	}
	if (!loaded.result.success) {
		throw new Error(`${configPath} is not a valid Cloudflare configuration:\n${loaded.result.error.issues.map(formatIssue).join("\n")}`);
	}
	const parsed = loaded.result.data;
	if (!isRecord(parsed) || parsed.worker === undefined) {
		throw new Error(`${configPath} defines no worker. Orange runs the Worker that its worker field defines.`);
	}
	const raw = api.convertToWranglerConfig(parsed);
	if (!isRecord(raw)) {
		throw new TypeError(`cf converted ${configPath} into an invalid Wrangler configuration`);
	}
	if (typeof raw.main !== "string" || !isAbsolute(raw.main)) return raw;
	// A `cf-worker` import gives a real path, such as /private/var for /var on macOS, so a `main`
	// below the config's real directory is taken from there. A string entrypoint is from the config's directory.
	const directory = dirname(configPath);
	const fromRealDirectory = relative(realpathSync(directory), raw.main);
	const below = fromRealDirectory !== ".." && !fromRealDirectory.startsWith(`..${sep}`) && !isAbsolute(fromRealDirectory);
	return { ...raw, main: (below ? fromRealDirectory : relative(directory, raw.main)).split(sep).join("/") };
}

/**
 * The config with the paths that Orange reads, `main` and Dockerfiles, made absolute from
 * `directory`, so that Wrangler reads it from another directory as from `directory`. As in Wrangler 4.129.0's
 * `isDockerfile`, a container `image` that names an existing file is a Dockerfile path, and any
 * other `image` is an image reference.
 */
export function withAbsolutePaths(raw: Record<string, unknown>, directory: string): Record<string, unknown> {
	const containers = Array.isArray(raw.containers)
		? raw.containers.map((container: unknown) => {
				if (!isRecord(container)) return container;
				const { image } = container;
				return typeof image === "string" && existsSync(resolve(directory, image)) ? { ...container, image: resolve(directory, image) } : container;
			})
		: undefined;
	return {
		...raw,
		...(typeof raw.main === "string" ? { main: resolve(directory, raw.main) } : {}),
		...(containers === undefined ? {} : { containers }),
	};
}

// The entries of `raw[field]` without `key`.
function withoutEntryField(raw: Record<string, unknown>, field: string, key: string): Record<string, unknown> {
	const entries = raw[field];
	if (!Array.isArray(entries)) return raw;
	return {
		...raw,
		[field]: entries.map((entry: unknown) => {
			if (!isRecord(entry)) return entry;
			const { [key]: _omitted, ...rest } = entry;
			return rest;
		}),
	};
}

/**
 * The config that `orange deploy` writes into the image's copy of the project, `projectRoot`, with
 * a marker that `orange serve` reads it by.
 * - It leaves out what cf converts from `dev` options, which only `cf dev` reads: an R2 binding's
 *   `local_dev` credentials, a Hyperdrive binding's `localConnectionString`, and the Access
 *   identity in `access.dev`. A runner reads its Hyperdrive connection string from
 *   CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>.
 * - Orange builds no container image, so a container's build context and build variables stay out.
 * - A container's Dockerfile, which the image has only when its real path is in the project, gets
 *   a path relative to the project, so the image does not name a path on this machine.
 */
export function imageCloudflareConfig(raw: Record<string, unknown>, projectRoot: string): Record<string, unknown> {
	const { access, ...withoutAccess } = withoutEntryField(withoutEntryField(raw, "r2_buckets", "local_dev"), "hyperdrive", "localConnectionString");
	const { dev: _devAccess, ...deployedAccess } = isRecord(access) ? access : {};
	const deployed: Record<string, unknown> = {
		[generatedConfigMarker]: cloudflareConfigFileName,
		...withoutAccess,
		...(Object.keys(deployedAccess).length === 0 ? {} : { access: deployedAccess }),
	};
	if (!Array.isArray(deployed.containers)) return deployed;
	const realRoot = realpathSync(projectRoot);
	return {
		...deployed,
		containers: deployed.containers.map((container: unknown, index) => {
			if (!isRecord(container)) return container;
			const { image_build_context: _buildContext, image_vars: _buildVariables, ...rest } = container;
			const { image } = rest;
			if (typeof image !== "string" || !existsSync(resolve(projectRoot, image))) return rest;
			// The real path, so a symlink to a file outside the project, which the image copies as a
			// link, counts as outside.
			const dockerfile = relative(realRoot, realpathSync(resolve(projectRoot, image)));
			if (dockerfile === ".." || dockerfile.startsWith(`..${sep}`) || isAbsolute(dockerfile)) {
				throw new ExpectedFailure(
					`OpenOrange copies only the project into the image, so containers[${index}]'s Dockerfile ${resolve(projectRoot, image)} must be inside ${projectRoot}. Move it into the project.`,
				);
			}
			return { ...rest, image: `./${dockerfile.split(sep).join("/")}` };
		}),
	};
}
