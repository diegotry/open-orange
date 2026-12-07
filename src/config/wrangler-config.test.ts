import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { getVarsForDev, loadWranglerConfigReader, type ConfigReadArgs } from "./wrangler-config.js";

// Orange reads configurations and `.dev.vars` with Wrangler's code without loading Wrangler. These
// tests hold it to what the pinned Wrangler itself returns.

interface Wrangler {
	unstable_readConfig(args: ConfigReadArgs, options: { hideWarnings: boolean }): Record<string, unknown>;
	unstable_convertConfigBindingsToStartWorkerBindings(config: Record<string, unknown>): unknown;
	unstable_getVarsForDev(
		configPath: string | undefined,
		envFiles: undefined,
		vars: unknown,
		env: string | undefined,
		silent: boolean,
		secrets: unknown,
	): unknown;
}

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const wranglerPromise = import("wrangler") as Promise<unknown> as Promise<Wrangler>;

// Runs `run` with Wrangler's console output captured instead of printed.
function quietly<Result>(run: () => Result): { result: Result; output: string } {
	const output: string[] = [];
	const original = { error: console.error, info: console.info, log: console.log, warn: console.warn };
	const capture = (...parts: unknown[]): void => {
		output.push(parts.map(String).join(" "));
	};
	Object.assign(console, { error: capture, info: capture, log: capture, warn: capture });
	try {
		const result = run();
		return { output: stripVTControlCharacters(output.join("\n")), result };
	} finally {
		Object.assign(console, original);
	}
}

function outcome<Result>(run: () => Result): { error: string } | { value: Result } {
	try {
		return { value: run() };
	} catch (error: unknown) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

async function configFiles(directory: string): Promise<string[]> {
	const files: string[] = [];
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
		const path = join(directory, entry.name);
		if (entry.isDirectory()) files.push(...(await configFiles(path)));
		else if (/^wrangler.*\.(jsonc?|toml)$/.test(entry.name)) files.push(path);
	}
	return files;
}

async function withEnvironment<Result>(
	variables: Record<string, string | undefined>,
	run: () => Promise<Result> | Result,
): Promise<Result> {
	const previous = Object.fromEntries(Object.keys(variables).map((name) => [name, process.env[name]]));
	const assign = (values: Record<string, string | undefined>): void => {
		for (const [name, value] of Object.entries(values)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	};
	assign(variables);
	try {
		return await run();
	} finally {
		assign(previous);
	}
}

test("Orange reads @cloudflare/workers-utils at the version the pinned Wrangler depends on", () => {
	const require = createRequire(import.meta.url);
	const wrangler = require("wrangler/package.json") as { dependencies: Record<string, string> };
	// The package exports no package.json, so read it beside its entry point.
	const workersUtils = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.resolve("@cloudflare/workers-utils")), "utf8"),
	) as { version: string };
	assert.equal(workersUtils.version, wrangler.dependencies["@cloudflare/workers-utils"]);
});

test("every configuration in the repository reads as Wrangler reads it, in each of its environments", async () => {
	const wrangler = await wranglerPromise;
	const reader = await loadWranglerConfigReader();
	const files = (
		await Promise.all(
			["src/config/fixtures", "tests/fixtures", "tests/cloudflare-examples", "examples"].map((directory) =>
				configFiles(join(repositoryRoot, directory)),
			),
		)
	).flat();
	assert.ok(files.length > 100, `found only ${files.length} configurations`);
	let compared = 0;
	for (const file of files) {
		const name = relative(repositoryRoot, file);
		const base = outcome(() => reader.readRawConfig({ config: file }, false));
		const environments = "value" in base ? Object.keys((base.value.env as object | undefined) ?? {}) : [];
		for (const env of [undefined, ...environments]) {
			const args = { config: file, ...(env === undefined ? {} : { env }) };
			const label = `${name}${env === undefined ? "" : ` --env ${env}`}`;
			const expected = quietly(() => outcome(() => wrangler.unstable_readConfig(args, { hideWarnings: false })));
			const actual = outcome(() => reader.readConfig(args, false));
			if ("error" in expected.result) {
				assert.deepEqual(actual, expected.result, label);
				continue;
			}
			assert.ok("value" in actual, `${label}: ${"error" in actual ? actual.error : ""}`);
			const config = actual.value.config as unknown as Record<string, unknown>;
			assert.deepEqual(config, expected.result.value, label);
			// Wrangler logs the same rendered warnings that Orange checks for unknown fields.
			for (const line of actual.value.warnings.split("\n").filter((line) => line.trim() !== "")) {
				assert.ok(expected.output.includes(line.trim()), `${label}: Wrangler did not warn ${JSON.stringify(line)}`);
			}
			assert.deepEqual(
				reader.convertBindings(config),
				wrangler.unstable_convertConfigBindingsToStartWorkerBindings(config),
				`${label}: bindings`,
			);
			const configPath = typeof config.userConfigPath === "string" ? config.userConfigPath : undefined;
			const secrets = config.secrets as { required?: string[] } | undefined;
			assert.deepEqual(
				outcome(() => getVarsForDev(configPath, config.vars as Record<string, unknown>, env, secrets, () => {})),
				quietly(() => outcome(() => wrangler.unstable_getVarsForDev(configPath, undefined, config.vars, env, true, secrets))).result,
				`${label}: vars`,
			);
			compared++;
		}
	}
	assert.ok(compared > 100, `compared only ${compared} configurations`);
});

const utf16 = (text: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);

const varsCases: {
	name: string;
	config: Record<string, unknown>;
	files: Record<string, string | Buffer>;
	env?: string;
	variables?: Record<string, string | undefined>;
	warns?: RegExp;
}[] = [
	{
		name: ".dev.vars overrides configured vars as secrets and keeps JSON vars",
		config: { vars: { PLAIN: "config", JSON_VAR: { nested: [1, 2] } } },
		files: { ".dev.vars": "PLAIN=local\nEXTRA=\"quoted # value\"\n# comment\nMULTI=\"a\nb\"\n" },
	},
	{
		name: ".dev.vars.<env> wins over .dev.vars for that environment",
		config: { vars: { A: "a" }, env: { staging: { vars: { A: "staging" } } } },
		files: { ".dev.vars": "A=base\nB=base\n", ".dev.vars.staging": "B=staging\n" },
		env: "staging",
	},
	{
		name: ".env files load in order, later files win, and references expand",
		config: {},
		files: {
			".env": "A=one\nB=${A}-b\nC=$A\nKEEP=\\${A}\n",
			".env.local": "A=two\n",
			".env.staging": "D=${A}${MISSING:-fallback}\n",
			".env.staging.local": "E=${D}\n",
		},
		env: "staging",
		variables: { MISSING: undefined },
	},
	{
		name: "secrets.required loads only declared keys and configured vars, from .env and process.env",
		config: { vars: { PLAIN: "config" }, secrets: { required: ["FROM_FILE", "FROM_PROCESS"] } },
		files: { ".env": "FROM_FILE=file\nPLAIN=file\nUNDECLARED=x\nREF=${FROM_PROCESS}\n" },
		variables: { FROM_PROCESS: "process" },
	},
	{
		name: "CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false skips .env files",
		config: { vars: { A: "config" } },
		files: { ".env": "A=env\n" },
		variables: { CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" },
	},
	{
		name: "CLOUDFLARE_INCLUDE_PROCESS_ENV=true layers process.env under .env values",
		config: {},
		files: { ".env": "FROM_FILE=${ORANGE_PARITY_PROCESS}-file\n" },
		variables: { CLOUDFLARE_INCLUDE_PROCESS_ENV: "TRUE", ORANGE_PARITY_PROCESS: "process" },
	},
	{
		name: "a .env file that is not UTF-8 is skipped with a warning",
		config: {},
		files: { ".env": utf16("A=1\n"), ".env.local": "B=2\n" },
		warns: /\/\.env" is not UTF-8 encoded.*Ignoring this file\./,
	},
	{
		name: "a .dev.vars file that is not UTF-8 fails",
		config: {},
		files: { ".dev.vars": utf16("A=1\n") },
	},
	{
		name: "an invalid CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV fails",
		config: {},
		files: {},
		variables: { CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "maybe" },
	},
];

for (const varsCase of varsCases) {
	test(`.dev.vars and .env load as in Wrangler: ${varsCase.name}`, async () => {
		const wrangler = await wranglerPromise;
		const directory = await mkdtemp(join(tmpdir(), "orange-vars-parity-"));
		try {
			const configPath = join(directory, "wrangler.json");
			await writeFile(configPath, JSON.stringify({ name: "parity", main: "worker.js", compatibility_date: "2026-09-03", ...varsCase.config }));
			await writeFile(join(directory, "worker.js"), "export default {};\n");
			for (const [name, contents] of Object.entries(varsCase.files)) await writeFile(join(directory, name), contents);
			await withEnvironment(
				{ CLOUDFLARE_INCLUDE_PROCESS_ENV: undefined, CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: undefined, ...varsCase.variables },
				() => {
					const config = quietly(() =>
						wrangler.unstable_readConfig({ config: configPath, ...(varsCase.env === undefined ? {} : { env: varsCase.env }) }, { hideWarnings: true }),
					).result;
					const secrets = config.secrets as { required?: string[] } | undefined;
					const warnings: string[] = [];
					const actual = outcome(() =>
						getVarsForDev(configPath, config.vars as Record<string, unknown>, varsCase.env, secrets, (message) => warnings.push(message)),
					);
					const expected = quietly(() =>
						outcome(() => wrangler.unstable_getVarsForDev(configPath, undefined, config.vars, varsCase.env, true, secrets)),
					);
					assert.deepEqual(actual, expected.result);
					if (varsCase.warns === undefined) {
						assert.deepEqual(warnings, []);
					} else {
						assert.equal(warnings.length, 1);
						assert.match(warnings[0] ?? "", varsCase.warns);
						assert.ok(expected.output.includes(warnings[0] ?? ""), "Wrangler warns the same text");
					}
				},
			);
		} finally {
			await rm(directory, { force: true, recursive: true });
		}
	});
}