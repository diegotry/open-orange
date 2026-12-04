import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

// Stands in for `vite build` with @cloudflare/vite-plugin on the `vite-redirect` fixture: it
// replaces the output directory with the fixture's build/ and points .wrangler/deploy/config.json
// at the configuration there, as the plugin does.
export async function viteBuild(
	projectDirectory: string,
	outputDirectory = join(projectDirectory, "dist", "vite_redirect"),
): Promise<void> {
	await rm(outputDirectory, { force: true, recursive: true });
	await cp(join(projectDirectory, "build"), outputDirectory, { recursive: true });
	const deployDirectory = join(projectDirectory, ".wrangler", "deploy");
	await mkdir(deployDirectory, { recursive: true });
	await writeFile(
		join(deployDirectory, "config.json"),
		JSON.stringify({ auxiliaryWorkers: [], configPath: relative(deployDirectory, join(outputDirectory, "wrangler.json")) }),
	);
}
