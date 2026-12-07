import { readFileSync } from "node:fs";
import path from "node:path";

import { getCloudflareIncludeProcessEnvFromEnv, getCloudflareLoadDevVarsFromDotEnv, UserError } from "@cloudflare/workers-utils";
import { caseInsensitiveEnv } from "@cloudflare/workers-utils/local-env";
import { parse, type DotenvParseOutput } from "dotenv";
import dotenvExpand from "dotenv-expand";

type VarBinding =
	| { type: "plain_text"; value: string }
	| { type: "json"; value: unknown }
	| { type: "secret_text"; value: string };

// Wrangler's `.dev.vars` and `.env` loading for `unstable_getVarsForDev`, which lives in
// workers-sdk's unpublished `@cloudflare/dev-helpers` package, so Orange reads configs without
// loading Wrangler. Mirrors dev-vars.ts and dot-env.ts:
// https://github.com/cloudflare/workers-sdk/blob/7ad81e9f9a8f9daa58f7d1e3ace60a2e18c738c6/packages/dev-helpers/src/dev-vars.ts#L60-L192
// https://github.com/cloudflare/workers-sdk/blob/7ad81e9f9a8f9daa58f7d1e3ace60a2e18c738c6/packages/dev-helpers/src/dot-env.ts#L21-L139
export function getVarsForDev(
	configPath: string | undefined,
	envFiles: string[] | undefined,
	vars: Record<string, unknown>,
	env: string | undefined,
	silent = false,
	secrets?: { required?: string[] },
): Record<string, VarBinding> {
	const result: Record<string, VarBinding> = {};
	for (const [key, value] of Object.entries(vars)) {
		result[key] = typeof value === "string" ? { type: "plain_text", value } : { type: "json", value };
	}
	const configDir = path.resolve(configPath ? path.dirname(configPath) : ".");
	let loaded: Record<string, string> | undefined;
	if (!envFiles?.length) {
		const devVarsPath = path.resolve(configDir, ".dev.vars");
		const devVars = (env !== undefined && readDotDevDotVars(`${devVarsPath}.${env}`)) || readDotDevDotVars(devVarsPath);
		if (devVars !== undefined) {
			if (!silent) console.log(`Using secrets defined in ${path.relative(process.cwd(), devVars.path)}`);
			loaded = devVars.parsed;
		}
	}
	if (loaded === undefined && getCloudflareLoadDevVarsFromDotEnv()) {
		const paths = (envFiles ?? defaultEnvFiles(env)).map((file) => path.resolve(configDir, file));
		loaded = loadDotEnv(paths, !!secrets || getCloudflareIncludeProcessEnvFromEnv(), silent);
	}
	if (secrets) {
		const required = secrets.required ?? [];
		for (const [key, value] of Object.entries(loaded ?? {})) {
			if (key in result || required.includes(key)) result[key] = { type: "secret_text", value };
		}
		const missing = required.filter((key) => loaded === undefined || !(key in loaded));
		if (!silent && missing.length > 0) {
			console.warn(
				`Missing required secrets: ${missing.join(", ")}. Add them to .dev.vars, .env, or set as environment variables.`,
			);
		}
	} else {
		for (const [key, value] of Object.entries(loaded ?? {})) result[key] = { type: "secret_text", value };
	}
	return result;
}

function readDotDevDotVars(filePath: string): { parsed: DotenvParseOutput; path: string } | undefined {
	const contents = readEnvFile(filePath);
	return contents === undefined ? undefined : { parsed: parse(contents), path: filePath };
}

function defaultEnvFiles(env: string | undefined): string[] {
	return env === undefined ? [".env", ".env.local"] : [".env", ".env.local", `.env.${env}`, `.env.${env}.local`];
}

// UTF-16 text decodes to replacement characters or NULs as UTF-8, so it is refused instead of
// parsing as no variables.
function readEnvFile(filePath: string): string | undefined {
	let contents: Buffer;
	try {
		contents = readFileSync(filePath);
	} catch (error: unknown) {
		const code = error instanceof Error && "code" in error ? error.code : undefined;
		if (code === "ENOENT" || code === "ENOTDIR") return undefined;
		throw error;
	}
	let text: string | undefined;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(contents);
	} catch {}
	if (text === undefined || text.includes("\0")) {
		throw new UserError(
			`The file "${path.relative(process.cwd(), filePath)}" is not UTF-8 encoded, so its variables cannot be read. Make sure to have the file saved as UTF-8 and try again.`,
			{ telemetryMessage: "env file invalid encoding" },
		);
	}
	return text;
}

function loadDotEnv(envPaths: string[], includeProcessEnv: boolean, silent: boolean): Record<string, string> {
	const parsed: Record<string, string> = process.platform === "win32" ? caseInsensitiveEnv() : {};
	for (const envPath of envPaths) {
		let contents: string | undefined;
		try {
			contents = readEnvFile(envPath);
		} catch (error: unknown) {
			if (error instanceof UserError) console.warn(`${error.message} Ignoring this file.`);
			continue;
		}
		if (contents === undefined) continue;
		Object.assign(parsed, parse(contents));
		if (!silent) console.log(`Using secrets defined in ${path.relative(process.cwd(), envPath)}`);
	}
	const expanded: Record<string, string> = process.platform === "win32" ? caseInsensitiveEnv() : {};
	if (includeProcessEnv) {
		Object.assign(expanded, process.env);
		if (!silent) console.log("Using secrets defined in process.env");
	}
	dotenvExpand.expand({ parsed, processEnv: expanded });
	return expanded;
}
