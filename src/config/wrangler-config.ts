import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

import type { Config, Diagnostics } from "@cloudflare/workers-utils/config";
import { caseInsensitiveEnv } from "@cloudflare/workers-utils/local-env";
import { parse } from "dotenv";
import { expand } from "dotenv-expand";

// Orange reads a Worker's configuration with the code Wrangler reads it with, without loading
// Wrangler itself: importing Wrangler costs about 0.9 s of CPU at every start (it loads the
// Cloudflare API SDK and Miniflare), `@cloudflare/workers-utils/config` about 0.05 s. Wrangler
// 4.169.1 pins @cloudflare/workers-utils 0.59.0, and both are published from
// cloudflare/workers-sdk@b5929df1feb943d438f7ac75c9b91f9c1c98ea67. Wrangler's own
// `unstable_readConfig`, `experimental_readRawConfig`, and
// `unstable_convertConfigBindingsToStartWorkerBindings` call these functions.
// `wrangler-config.test.ts` checks that both give the same results.

export interface ConfigReadArgs {
	config?: string;
	env?: string;
	script?: string;
}

export interface ConfigBinding {
	readonly type: string;
	readonly [field: string]: unknown;
}

export interface WranglerConfigReader {
	/** The normalized configuration and its rendered validation warnings, which Wrangler would log. */
	readConfig(args: ConfigReadArgs, useRedirectIfAvailable: boolean): { config: Config; warnings: string };
	readRawConfig(args: ConfigReadArgs, useRedirectIfAvailable: boolean): Record<string, unknown>;
	/** Wrangler's `unstable_convertConfigBindingsToStartWorkerBindings`. */
	convertBindings(config: Record<string, unknown>): Record<string, ConfigBinding>;
}

let readerPromise: Promise<WranglerConfigReader> | undefined;

// Loaded on first use, so commands that read no configuration do not pay for it.
export function loadWranglerConfigReader(): Promise<WranglerConfigReader> {
	return (readerPromise ??= (async () => {
		const workersUtils = await import("@cloudflare/workers-utils/config");
		return {
			readConfig(args, useRedirectIfAvailable) {
				let warnings = "";
				const config = workersUtils.readConfig(args, {
					// The only info message is the note that Wrangler followed a redirected
					// configuration, which Wrangler's logger drops below its warn level.
					logger: { info() {}, warn() {} },
					logWarnings(diagnostics: Diagnostics) {
						if (diagnostics.hasWarnings()) warnings = diagnostics.renderWarnings();
					},
					useRedirectIfAvailable,
				});
				return { config, warnings };
			},
			readRawConfig(args, useRedirectIfAvailable) {
				return workersUtils.experimental_readRawConfig(args, { useRedirectIfAvailable }).rawConfig as Record<string, unknown>;
			},
			convertBindings(config) {
				// Wrangler's `unstable_convertConfigBindingsToStartWorkerBindings`:
				// https://github.com/cloudflare/workers-sdk/blob/b5929df1feb943d438f7ac75c9b91f9c1c98ea67/packages/wrangler/src/api/startDevWorker/utils.ts
				return workersUtils.convertConfigToBindings(config as Partial<Config>, {
					usePreviewIds: true,
				}) as Record<string, ConfigBinding>;
			},
		} satisfies WranglerConfigReader;
	})());
}

export type VarBinding =
	| { type: "json"; value: unknown }
	| { type: "plain_text"; value: string }
	| { type: "secret_text"; value: string };

/**
 * Wrangler's `getVarsForDev` with `silent` set and no `envFiles`, which is how Orange calls it:
 * the configured vars, then `.dev.vars` (or `.env` files) over them as secret text, and
 * `secrets.required` limiting which keys load. Wrangler publishes it only inside its own bundle,
 * so this is a copy of its source. `warn` gets what Wrangler logs as a warning.
 * https://github.com/cloudflare/workers-sdk/blob/b5929df1feb943d438f7ac75c9b91f9c1c98ea67/packages/dev-helpers/src/dev-vars.ts#L60-L149
 */
export function getVarsForDev(
	configPath: string | undefined,
	vars: Readonly<Record<string, unknown>>,
	env: string | undefined,
	secrets: { required?: readonly string[] } | undefined,
	warn: (message: string) => void,
): Record<string, VarBinding> {
	const result: Record<string, VarBinding> = {};
	for (const [key, value] of Object.entries(vars)) {
		result[key] = typeof value === "string" ? { type: "plain_text", value } : { type: "json", value };
	}
	const configDir = resolve(configPath === undefined ? "." : dirname(configPath));
	let loadedSecrets: Record<string, string> | undefined = loadDotDevDotVars(resolve(configDir, ".dev.vars"), env);
	if (loadedSecrets === undefined && cloudflareLoadDevVarsFromDotEnv()) {
		loadedSecrets = loadDotEnv(
			defaultEnvFiles(env).map((file) => resolve(configDir, file)),
			secrets !== undefined || cloudflareIncludeProcessEnv(),
			warn,
		);
	}
	if (secrets !== undefined) {
		const required = secrets.required ?? [];
		for (const [key, value] of Object.entries(loadedSecrets ?? {})) {
			if (key in result || required.includes(key)) result[key] = { type: "secret_text", value };
		}
	} else {
		for (const [key, value] of Object.entries(loadedSecrets ?? {})) {
			result[key] = { type: "secret_text", value };
		}
	}
	return result;
}

// https://github.com/cloudflare/workers-sdk/blob/b5929df1feb943d438f7ac75c9b91f9c1c98ea67/packages/dev-helpers/src/dev-vars.ts#L163-L192
function loadDotDevDotVars(envPath: string, env: string | undefined): Record<string, string> | undefined {
	const tryLoad = (path: string): Record<string, string> | undefined => {
		const contents = readEnvFile(path);
		return contents === undefined ? undefined : parse(contents);
	};
	return (env !== undefined ? tryLoad(`${envPath}.${env}`) : undefined) ?? tryLoad(envPath);
}

class EnvFileEncodingError extends Error {}

// https://github.com/cloudflare/workers-sdk/blob/b5929df1feb943d438f7ac75c9b91f9c1c98ea67/packages/dev-helpers/src/dot-env.ts#L21-L48
function readEnvFile(filePath: string): string | undefined {
	let contents: Buffer;
	try {
		contents = readFileSync(filePath);
	} catch (error: unknown) {
		if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
			return undefined;
		}
		throw error;
	}
	let text: string | undefined;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(contents);
	} catch {}
	if (text === undefined || text.includes("\0")) {
		throw new EnvFileEncodingError(
			`The file "${relative(process.cwd(), filePath)}" is not UTF-8 encoded, so its variables cannot be read. ` +
				"Make sure to have the file saved as UTF-8 and try again.",
		);
	}
	return text;
}

// https://github.com/cloudflare/workers-sdk/blob/b5929df1feb943d438f7ac75c9b91f9c1c98ea67/packages/dev-helpers/src/dot-env.ts#L57-L65
function defaultEnvFiles(env: string | undefined): string[] {
	return env === undefined ? [".env", ".env.local"] : [".env", ".env.local", `.env.${env}`, `.env.${env}.local`];
}

// Later files win, then `${VAR}` references expand, against `process.env` when it is included.
// https://github.com/cloudflare/workers-sdk/blob/b5929df1feb943d438f7ac75c9b91f9c1c98ea67/packages/dev-helpers/src/dot-env.ts#L82-L139
function loadDotEnv(
	envPaths: readonly string[],
	includeProcessEnv: boolean,
	warn: (message: string) => void,
): Record<string, string> {
	const isWindows = process.platform === "win32";
	const parsedEnv: Record<string, string> = isWindows ? caseInsensitiveEnv() : {};
	for (const envPath of envPaths) {
		let contents: string | undefined;
		try {
			contents = readEnvFile(envPath);
		} catch (error: unknown) {
			if (error instanceof EnvFileEncodingError) warn(`${error.message} Ignoring this file.`);
			continue;
		}
		if (contents !== undefined) Object.assign(parsedEnv, parse(contents));
	}
	const expandedEnv: Record<string, string> = isWindows ? caseInsensitiveEnv() : {};
	if (includeProcessEnv) Object.assign(expandedEnv, process.env);
	expand({ parsed: parsedEnv, processEnv: expandedEnv });
	return expandedEnv;
}

// https://github.com/cloudflare/workers-sdk/blob/b5929df1feb943d438f7ac75c9b91f9c1c98ea67/packages/workers-utils/src/environment-variables/factory.ts#L191-L219
function booleanEnvironmentVariable(name: string, defaultValue: boolean): boolean {
	const value = process.env[name];
	if (value === undefined) return defaultValue;
	switch (value.toLowerCase()) {
		case "true":
			return true;
		case "false":
			return false;
		default:
			throw new Error(`Expected ${name} to be "true" or "false", but got ${JSON.stringify(value)}`);
	}
}

// https://github.com/cloudflare/workers-sdk/blob/b5929df1feb943d438f7ac75c9b91f9c1c98ea67/packages/workers-utils/src/environment-variables/misc-variables.ts#L347-L363
const cloudflareLoadDevVarsFromDotEnv = (): boolean =>
	booleanEnvironmentVariable("CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV", true);
const cloudflareIncludeProcessEnv = (): boolean => booleanEnvironmentVariable("CLOUDFLARE_INCLUDE_PROCESS_ENV", false);