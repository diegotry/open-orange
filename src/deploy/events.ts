// What a deploy reports while it runs. `orange deploy --json` prints each event as one line, and the
// result (`deployed` or `dry_run`) is the last one.

export type DeployEvent =
	| { readonly type: "warning"; readonly message: string }
	| { readonly type: "start"; readonly image: string; readonly cluster: string; readonly region: string; readonly pool: string }
	| { readonly type: "image_build"; readonly reference: string }
	| { readonly type: "upload"; readonly buildId: string; readonly bytes: number }
	| { readonly type: "upload_retry"; readonly attempt: number; readonly reason: string; readonly waitMs: number }
	| { readonly type: "prepare"; readonly buildId: string }
	| { readonly type: "build_ready"; readonly buildId: string }
	| { readonly type: "secret"; readonly name: string; readonly changed: boolean; readonly version: number }
	// Secrets that a rollback pinned, which the pool now takes at their latest version.
	| { readonly type: "unpin"; readonly names: readonly string[] }
	| { readonly type: "rollout"; readonly pool: string; readonly buildId: string; readonly created: boolean }
	| DeployResult;

/** A build that `build` made and Rivet Cloud has prepared, ready for `rollout`. */
export interface BuildResult {
	readonly buildId: string;
	/** `image:tag` of the build. */
	readonly reference: string;
}

/** The result of a deploy: the pool runs the build, or a dry run wrote the build context. */
export type DeployResult = DeployedResult | DryRunResult;

export interface DeployedResult {
	readonly type: "deployed";
	// `image:tag` of the build. Unset when `--build` names a build whose image Rivet Cloud does not report.
	readonly reference?: string;
	readonly buildId: string;
	readonly cluster: string;
	readonly region: string;
	readonly pool: string;
	// The pool's public URL.
	readonly url: string;
}

export interface DryRunResult {
	readonly type: "dry_run";
	// Unset with `--build`, which writes no build context.
	readonly dockerfile?: string;
	readonly context?: string;
	readonly reference?: string;
	readonly build?: string;
	readonly cluster?: string;
	readonly region?: string;
	readonly pool: string;
	readonly cloudApi: string;
	readonly hasToken: boolean;
	// Undefined when the pool keeps its variables and secrets.
	readonly variables?: readonly string[];
	// The variable each cluster secret sets.
	readonly secrets?: readonly { readonly name: string; readonly secret: string }[];
	// The commands that build and run the image without Rivet Cloud, as argument lists.
	readonly selfHost?: { readonly build: readonly string[]; readonly run: readonly string[] };
}
