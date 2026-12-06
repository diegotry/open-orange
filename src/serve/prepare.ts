import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { stop as stopEsbuild } from "esbuild";

import { ExpectedFailure } from "../cli/issue-report.js";
import { loadWranglerConfiguration, type ResolvedWranglerConfiguration } from "../config/load-wrangler.js";
import { bundleForServe, type ServeBundle } from "./session.js";

/** Set in an `orange deploy` image whose custom build ran on the machine that deployed. */
export const customBuildDoneVariable = "ORANGE_CUSTOM_BUILD_DONE";

export interface ServePrepareRequest {
	configPaths: (string | undefined)[];
	/** Each Worker's bundle goes in `<directory>/<index>`. */
	directory: string;
	environment?: string;
}

export interface PreparedServe {
	bundles: ServeBundle[];
	configs: ResolvedWranglerConfiguration[];
	warnings: string[];
}

/** Loads each Worker's Wrangler configuration and bundles it for production. */
export async function prepareServe(request: ServePrepareRequest): Promise<PreparedServe> {
	const configs: ResolvedWranglerConfiguration[] = [];
	const warnings: string[] = [];
	for (const configPath of request.configPaths) {
		const loaded = await loadWranglerConfiguration({
			deployed: true,
			runnerEnvironment: process.env,
			useRedirectIfAvailable: true,
			...(configPath === undefined ? {} : { configPath }),
			...(request.environment === undefined ? {} : { environment: request.environment }),
		});
		warnings.push(...loaded.warnings);
		if (loaded.build !== undefined && process.env[customBuildDoneVariable] !== "1") {
			throw new ExpectedFailure("orange serve does not run custom builds. Build the Worker before the image starts.");
		}
		configs.push(loaded);
	}
	const bundles: ServeBundle[] = [];
	for (const [index, config] of configs.entries()) {
		bundles.push(await bundleForServe(config, join(request.directory, String(index))));
	}
	// esbuild's service process keeps the memory of the largest build.
	await stopEsbuild();
	return { bundles, configs, warnings };
}

type PrepareReply =
	| { ok: true; prepared: PreparedServe }
	| { expected: boolean; message: string; ok: false; stack?: string };

const childVariable = "ORANGE_SERVE_PREPARE_CHILD";

function prepareChildPath(): string {
	const packagedPath = fileURLToPath(new URL("./serve-prepare.js", import.meta.url));
	if (existsSync(packagedPath)) return packagedPath;
	const sourcePath = fileURLToPath(new URL("./prepare-child.ts", import.meta.url));
	if (existsSync(sourcePath)) return sourcePath;
	throw new Error("OpenOrange serve preparation artifact is missing");
}

/**
 * Runs `prepareServe` in a child process that exits once it answers, so `orange serve`, which
 * stays up for the whole deployment, does not hold the memory of loading the configuration and
 * bundling.
 */
export async function prepareServeInChild(request: ServePrepareRequest): Promise<PreparedServe> {
	const childPath = prepareChildPath();
	const child = fork(childPath, [], {
		env: { ...process.env, [childVariable]: "1" },
		execArgv: childPath.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : [],
		serialization: "advanced",
		stdio: ["ignore", "inherit", "inherit", "ipc"],
	});
	const reply = await new Promise<PrepareReply>((resolveReply, rejectReply) => {
		child.once("message", (message) => resolveReply(message as PrepareReply));
		child.once("error", rejectReply);
		child.once("exit", (code, signal) =>
			rejectReply(new Error(`orange serve's preparation exited before it answered (code ${code ?? "none"}, signal ${signal ?? "none"})`)),
		);
		child.send(request);
	});
	if (child.connected) child.disconnect();
	if (reply.ok) return reply.prepared;
	if (reply.expected) throw new ExpectedFailure(reply.message);
	const error = new Error(reply.message);
	if (reply.stack !== undefined) error.stack = reply.stack;
	throw error;
}

/** The child side of `prepareServeInChild`. */
export function runServePrepareChild(): void {
	if (process.env[childVariable] !== "1" || process.send === undefined) {
		throw new Error("orange serve's preparation runs only as a child of orange serve");
	}
	process.once("message", (request: ServePrepareRequest) => {
		void (async () => {
			let reply: PrepareReply;
			try {
				reply = { ok: true, prepared: await prepareServe(request) };
			} catch (error: unknown) {
				reply = {
					expected: error instanceof ExpectedFailure,
					message: error instanceof Error ? error.message : String(error),
					ok: false,
					...(error instanceof Error && error.stack !== undefined ? { stack: error.stack } : {}),
				};
			}
			process.send?.(reply, () => process.disconnect());
		})();
	});
}
