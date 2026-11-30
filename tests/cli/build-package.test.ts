import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { init, parse } from "es-module-lexer";

import { buildPackage } from "../../src/build/build-package.js";
import { runtimeModuleEntrypoints } from "../../src/build/rewrite-module-imports.js";

// Maps a packaged artifact such as `node/assert-strict` or `node-fs-promises` back to the
// `node:` specifier a Worker imports.
function nodeSpecifier(artifact: string): string | undefined {
	if (artifact.startsWith("node/")) {
		return `node:${artifact.slice("node/".length).replace("-", "/")}`;
	}
	if (artifact === "node-fs") return "node:fs";
	if (artifact === "node-fs-promises") return "node:fs/promises";
	if (artifact === "node-http") return "node:http";
	return undefined;
}

// Reduces `@scope/name/sub/path` or `name/sub/path` to the package name npm installs.
function packageName(specifier: string): string {
	const parts = specifier.split("/");
	return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

// Collects every package a built file loads at runtime: static imports,
// `export from`, literal dynamic imports, and literal `require` calls.
function bareImports(source: string): string[] {
	const specifiers = parse(source)[0].flatMap((entry) =>
		entry.n === undefined ? [] : [entry.n],
	);
	for (const match of source.matchAll(/\brequire\(\s*(["'])([^"']+)\1\s*\)/g)) {
		specifiers.push(match[2]);
	}
	return specifiers.filter(
		(specifier) =>
			!specifier.startsWith(".") &&
			!specifier.startsWith("/") &&
			!specifier.startsWith("file:") &&
			!isBuiltin(specifier),
	);
}

// The export names of each module in a plain Node process that runs a script file. The test
// runner's own process is no oracle: the tsx CLI that runs it adds an own `emit` to `process`, and
// `--eval` adds `_eval`, so either looks like a stock `node:process` export.
async function stockExports(specifiers: readonly string[]): Promise<Map<string, string[]>> {
	const directory = await mkdtemp(join(tmpdir(), "open-orange-stock-exports-"));
	try {
		const script = join(directory, "stock-exports.mjs");
		await writeFile(
			script,
			`const names = {};
for (const specifier of ${JSON.stringify(specifiers)}) names[specifier] = Object.keys(await import(specifier));
process.stdout.write(JSON.stringify(names));`,
		);
		const { NODE_OPTIONS: _nodeOptions, ...environment } = process.env;
		const output = execFileSync(process.execPath, [script], { encoding: "utf8", env: environment });
		const parsed: unknown = JSON.parse(output);
		assert.ok(typeof parsed === "object" && parsed !== null, output);
		const stock = new Map<string, string[]>();
		for (const [specifier, names] of Object.entries(parsed)) {
			assert.ok(Array.isArray(names) && names.every((name) => typeof name === "string"), output);
			stock.set(specifier, names);
		}
		return stock;
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
}

describe("packaged node: modules", () => {
	let outputDirectory: string;
	const userScript = "export const mine = 1;\n";
	const userTypes = "export declare const mine: number;\n";

	before(async () => {
		outputDirectory = await mkdtemp(join(tmpdir(), "open-orange-package-"));
		await writeFile(join(outputDirectory, "my-script.js"), userScript);
		await mkdir(join(outputDirectory, "types"));
		await writeFile(join(outputDirectory, "types", "consumer.d.ts"), userTypes);
		// As `pnpm build <directory>` from the repository root, with a relative path.
		await buildPackage(relative(process.cwd(), outputDirectory));
	});

	after(async () => {
		await rm(outputDirectory, { force: true, recursive: true });
	});

	it("when the output directory holds a file the build did not write, the build keeps it, and every module the CLI imports exists", async () => {
		await init;
		assert.equal(await readFile(join(outputDirectory, "my-script.js"), "utf8"), userScript);
		assert.equal(await readFile(join(outputDirectory, "types", "consumer.d.ts"), "utf8"), userTypes);
		const missing: string[] = [];
		const pending = [join(outputDirectory, "bin.js")];
		const seen = new Set<string>();
		for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
			if (seen.has(file)) continue;
			seen.add(file);
			if (!existsSync(file)) {
				missing.push(relative(outputDirectory, file));
				continue;
			}
			for (const { n: specifier } of parse(await readFile(file, "utf8"))[0]) {
				if (specifier?.startsWith(".") === true) pending.push(resolve(dirname(file), specifier));
			}
		}
		assert.deepEqual(missing, []);
		assert.ok(seen.size > 2, "the CLI loads its commands from chunks");
	});

	it("only the CLI entry starts with a #! line, so the library entry and the chunks import as plain modules", async () => {
		const built = (await readdir(outputDirectory)).filter((file) => file.endsWith(".js") && file !== "my-script.js");
		assert.ok(built.includes("index.js"), built.join(", "));
		const executable: string[] = [];
		for (const file of built) {
			if ((await readFile(join(outputDirectory, file), "utf8")).startsWith("#!")) executable.push(file);
		}
		assert.deepEqual(executable, ["bin.js"]);
	});

	it("when a Worker imports any stock export of a shimmed node: module from the built package, the export exists", async () => {
		const missing: string[] = [];
		const artifacts = Object.keys(runtimeModuleEntrypoints).flatMap((artifact) => {
			const specifier = nodeSpecifier(artifact);
			return specifier === undefined ? [] : [{ artifact, specifier }];
		});
		const stock = await stockExports(artifacts.map(({ specifier }) => specifier));
		for (const { artifact, specifier } of artifacts) {
			const packaged = await import(
				pathToFileURL(join(outputDirectory, "runtime", `${artifact}.js`)).href
			);
			for (const name of stock.get(specifier) ?? []) {
				if (!(name in packaged)) missing.push(`${specifier} ${name}`);
			}
		}
		assert.deepEqual(missing, []);
	});

	it("when the published package runs, every package its built output imports is a declared dependency", async () => {
		await init;
		const manifest = JSON.parse(await readFile("package.json", "utf8"));
		const declared = new Set(
			[
				manifest.dependencies,
				manifest.optionalDependencies,
				manifest.peerDependencies,
			].flatMap((dependencies) => Object.keys(dependencies ?? {})),
		);
		const undeclared = new Set<string>();
		const files = await readdir(outputDirectory, { recursive: true });
		for (const file of files) {
			if (!/\.(c|m)?js$/.test(file)) continue;
			const source = await readFile(join(outputDirectory, file), "utf8");
			for (const specifier of bareImports(source)) {
				const name = packageName(specifier);
				if (!declared.has(name)) undeclared.add(`${name} (${file})`);
			}
		}
		assert.deepEqual([...undeclared].sort(), []);
	});
});

describe("a build's list of its own files", () => {
	it("when that list is a symlink, the build refuses it and never writes through it", async () => {
		const directory = await mkdtemp(join(tmpdir(), "open-orange-package-link-"));
		try {
			const sentinel = join(directory, "package.json");
			const sentinelText = '{"name":"sentinel"}\n';
			await writeFile(sentinel, sentinelText);
			const outputDirectory = join(directory, "out");
			await mkdir(outputDirectory);
			await symlink("../package.json", join(outputDirectory, "cli-files.json"));
			await assert.rejects(buildPackage(outputDirectory), /cli-files\.json is a symlink/);
			assert.equal(await readFile(sentinel, "utf8"), sentinelText);
		} finally {
			await rm(directory, { force: true, recursive: true });
		}
	});
});
