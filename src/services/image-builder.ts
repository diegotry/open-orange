import { spawn } from "node:child_process";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { DockerError } from "./errors.js";

export interface ImageBuilderShape {
	// Docker is on PATH and its daemon answers. Run before anything is built or sent.
	readonly preflight: () => Effect.Effect<void, DockerError>;
	readonly build: (image: { contextDirectory: string; dockerfilePath: string; reference: string }) => Effect.Effect<void, DockerError>;
	// Writes the image as a `docker image save` tarball.
	readonly save: (reference: string, tarballPath: string) => Effect.Effect<void, DockerError>;
}

/** Builds the image of a Worker for linux/amd64. */
export class ImageBuilder extends Context.Service<ImageBuilder, ImageBuilderShape>()("open-orange/ImageBuilder") {}

const missingDocker = "orange deploy needs Docker to build the image. Install Docker, or pass --build <id> to roll out a build that exists.";
// `docker version` waits for the daemon, which can hang on a stale socket.
const preflightTimeout = "30 seconds";

/** Runs the `docker` CLI on PATH. Docker's own output goes to stderr, so stdout holds only Orange's. */
export const dockerImageBuilderLayer: Layer.Layer<ImageBuilder> = Layer.succeed(
	ImageBuilder,
	ImageBuilder.of({
		build: Effect.fn("ImageBuilder.build")(function* ({ contextDirectory, dockerfilePath, reference }) {
			yield* docker("docker build", ["build", "--platform", "linux/amd64", "-f", dockerfilePath, "-t", reference, contextDirectory]);
		}),
		preflight: Effect.fn("ImageBuilder.preflight")(function* () {
			const result = yield* runDocker(["version", "--format", "{{.Server.Version}}"], "capture").pipe(
				Effect.timeoutOrElse({
					duration: preflightTimeout,
					orElse: () => Effect.fail(new DockerError({ message: `The Docker daemon did not answer within ${preflightTimeout}. Restart Docker, or pass --build <id> to roll out a build that exists.`, reportable: false })),
				}),
			);
			if (result.code === 0) return;
			const reason = result.stderr.trim().split("\n").at(-1) ?? "";
			return yield* new DockerError({
				message: `orange deploy can't reach the Docker daemon${reason === "" ? "." : `: ${/[.!?]$/.test(reason) ? reason : `${reason}.`}`} Start Docker, or pass --build <id> to roll out a build that exists.`,
				reportable: false,
			});
		}),
		save: Effect.fn("ImageBuilder.save")(function* (reference: string, tarballPath: string) {
			yield* docker("docker image save", ["image", "save", "-o", tarballPath, reference]);
		}),
	}),
);

function docker(label: string, args: readonly string[]): Effect.Effect<void, DockerError> {
	return runDocker(args, "stderr").pipe(
		Effect.flatMap(({ code }) =>
			code === 0 ? Effect.void : Effect.fail(new DockerError({ message: `${label} failed with exit code ${code}. See its output above.`, reportable: true })),
		),
	);
}

// `capture` keeps stderr to name why the command failed. `stderr` passes the output through.
function runDocker(args: readonly string[], output: "capture" | "stderr"): Effect.Effect<{ code: number; stderr: string }, DockerError> {
	return Effect.callback<{ code: number; stderr: string }, DockerError>((resumeOnce, signal) => {
		// A failed spawn emits `error` and then `close`. The first one decides.
		let resumed = false;
		const resume = (effect: Effect.Effect<{ code: number; stderr: string }, DockerError>): void => {
			if (resumed) return;
			resumed = true;
			resumeOnce(effect);
		};
		const child = spawn("docker", args, {
			signal,
			stdio: ["ignore", output === "stderr" ? process.stderr : "ignore", output === "stderr" ? "inherit" : "pipe"],
		});
		let stderr = "";
		child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
			if (stderr.length < 4096) stderr += chunk;
		});
		child.once("error", (error) => {
			if (Reflect.get(error, "code") === "ENOENT") resume(Effect.fail(new DockerError({ message: missingDocker, reportable: false })));
			else if (!signal.aborted) resume(Effect.die(error));
		});
		child.once("close", (code) => resume(Effect.succeed({ code: code ?? 1, stderr })));
	});
}
