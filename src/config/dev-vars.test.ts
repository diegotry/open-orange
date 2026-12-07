import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { getVarsForDev } from "./dev-vars.js";

type Files = Record<string, string | Buffer>;

interface Case {
	name: string;
	files: Files;
	vars?: Record<string, unknown>;
	env?: string;
	envFiles?: string[];
	secrets?: { required?: string[] };
	processEnv?: Record<string, string>;
	expected: Record<string, unknown>;
	warnings?: RegExp[];
}

const secret = (value: string) => ({ type: "secret_text", value });
const utf16 = Buffer.from("﻿KEY=value\n", "utf16le");

// Mirrors Wrangler's `.dev.vars` and `.env` loading, which Orange copies in dev-vars.ts.
const cases: Case[] = [
	{
		name: "configured vars become plain text or JSON bindings",
		files: {},
		vars: { TEXT: "a", OBJECT: { n: 1 } },
		expected: { TEXT: { type: "plain_text", value: "a" }, OBJECT: { type: "json", value: { n: 1 } } },
	},
	{
		name: ".dev.vars becomes secrets that override configured vars, and .env is then ignored",
		files: { ".dev.vars": "TEXT=b\nTOKEN=t\n", ".env": "FROM_ENV=x\n" },
		vars: { TEXT: "a" },
		expected: { TEXT: secret("b"), TOKEN: secret("t") },
	},
	{
		name: ".dev.vars.<env> wins over .dev.vars",
		files: { ".dev.vars": "KEY=base\n", ".dev.vars.staging": "KEY=staging\n" },
		env: "staging",
		expected: { KEY: secret("staging") },
	},
	{
		name: "an environment without .dev.vars.<env> falls back to .dev.vars",
		files: { ".dev.vars": "KEY=base\n" },
		env: "staging",
		expected: { KEY: secret("base") },
	},
	{
		name: "without .dev.vars, later .env files win: .env, .env.local, .env.<env>, .env.<env>.local",
		files: {
			".env": "A=env\nB=env\nC=env\nD=env\n",
			".env.local": "B=local\nC=local\nD=local\n",
			".env.staging": "C=staging\nD=staging\n",
			".env.staging.local": "D=staging-local\n",
		},
		env: "staging",
		expected: { A: secret("env"), B: secret("local"), C: secret("staging"), D: secret("staging-local") },
	},
	{
		name: "explicit env files replace .dev.vars and the default .env files",
		files: { ".dev.vars": "KEY=dev-vars\n", ".env": "KEY=env\n", "custom.env": "KEY=custom\n" },
		envFiles: ["custom.env"],
		expected: { KEY: secret("custom") },
	},
	{
		name: ".env values expand references to earlier values",
		files: { ".env": "HOST=example.com\nURL=https://${HOST}/path\n" },
		expected: { HOST: secret("example.com"), URL: secret("https://example.com/path") },
	},
	{
		name: "CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false turns .env loading off",
		files: { ".env": "KEY=env\n" },
		processEnv: { CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" },
		expected: {},
	},
	{
		name: "secrets.required keeps required keys and configured vars, and warns about missing ones",
		files: { ".dev.vars": "REQUIRED=r\nTEXT=override\nEXTRA=e\n" },
		vars: { TEXT: "a" },
		secrets: { required: ["REQUIRED", "MISSING"] },
		expected: { REQUIRED: secret("r"), TEXT: secret("override") },
		warnings: [/Missing required secrets: MISSING\./],
	},
	{
		name: "declared secrets read the process environment through .env loading",
		files: {},
		secrets: { required: ["FROM_PROCESS"] },
		processEnv: { FROM_PROCESS: "p", NOT_DECLARED: "n" },
		expected: { FROM_PROCESS: secret("p") },
	},
	{
		name: "CLOUDFLARE_INCLUDE_PROCESS_ENV=true adds the process environment without declared secrets",
		files: { ".env": "KEY=env\n" },
		processEnv: { CLOUDFLARE_INCLUDE_PROCESS_ENV: "true", FROM_PROCESS: "p" },
		// The whole process environment is included, the flag too.
		expected: { CLOUDFLARE_INCLUDE_PROCESS_ENV: secret("true"), KEY: secret("env"), FROM_PROCESS: secret("p") },
	},
	{
		name: "a .env file that is not UTF-8 is ignored with a warning",
		files: { ".env": utf16, ".env.local": "KEY=local\n" },
		expected: { KEY: secret("local") },
		warnings: [/\.env" is not UTF-8 encoded.*Ignoring this file\./],
	},
];

for (const entry of cases) {
	test(`getVarsForDev: ${entry.name}`, async () => {
		await withProject(entry.files, entry.processEnv ?? {}, async (directory, warnings, ambient) => {
			const result = getVarsForDev(
				join(directory, "wrangler.jsonc"),
				entry.envFiles,
				entry.vars ?? {},
				entry.env,
				false,
				entry.secrets,
			);
			// The test runner's own environment is left out; the variables a case sets are compared.
			const compared = Object.fromEntries(Object.entries(result).filter(([key]) => !ambient.has(key)));
			assert.deepEqual(compared, entry.expected);
			for (const warning of entry.warnings ?? []) {
				assert.ok(warnings.some((line) => warning.test(line)), `no warning matched ${warning}: ${JSON.stringify(warnings)}`);
			}
		});
	});
}

test("getVarsForDev: a .dev.vars file that is not UTF-8 fails", async () => {
	await withProject({ ".dev.vars": utf16 }, {}, async (directory) => {
		assert.throws(
			() => getVarsForDev(join(directory, "wrangler.jsonc"), undefined, {}, undefined, true),
			/\.dev\.vars" is not UTF-8 encoded/,
		);
	});
});

async function withProject(
	files: Files,
	processEnv: Record<string, string>,
	run: (directory: string, warnings: string[], ambient: ReadonlySet<string>) => Promise<void>,
): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "open-orange-dev-vars-"));
	const saved = { ...process.env };
	const { log, warn } = console;
	const warnings: string[] = [];
	try {
		for (const [name, contents] of Object.entries(files)) await writeFile(join(directory, name), contents);
		delete process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV;
		delete process.env.CLOUDFLARE_INCLUDE_PROCESS_ENV;
		Object.assign(process.env, processEnv);
		console.log = () => {};
		console.warn = (...parts: unknown[]) => warnings.push(parts.join(" "));
		await run(directory, warnings, new Set(Object.keys(saved)));
	} finally {
		console.log = log;
		console.warn = warn;
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		await rm(directory, { force: true, recursive: true });
	}
}
