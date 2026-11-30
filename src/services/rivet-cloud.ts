import { createReadStream } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";

import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { attempt, CredentialsError, RivetCloudError } from "./errors.js";

// A client for the cluster endpoints of the Rivet Cloud API that `orange deploy` and
// `orange d1 --remote` call, and for the signed URL that a build's image uploads to.
// https://cloud-api.rivet.dev/v2/openapi.json

export interface CloudConnection {
	readonly apiUrl: string;
	readonly cluster: string;
	// The organization a login token acts in, because a login token names only the user.
	readonly organization?: string;
	// The token for a request. `force` asks for a new one after Rivet Cloud rejected it.
	token(force?: boolean): Promise<string>;
}

const BuildFailure = Schema.Struct({ code: Schema.String, fault: Schema.String, message: Schema.String });

const Build = Schema.Struct({
	build_id: Schema.String,
	failure: Schema.NullOr(BuildFailure),
	// The `image:tag` the build was registered with.
	image: Schema.optional(Schema.NullOr(Schema.String)),
	status: Schema.String,
});
export type RivetBuild = typeof Build.Type;

const CreatedBuild = Schema.Struct({ build_id: Schema.String, upload_url: Schema.String });

const Region = Schema.Struct({ endpoints: Schema.Struct({ public: Schema.String }), region: Schema.String });
export type RivetRegion = typeof Region.Type;
const Regions = Schema.Struct({ items: Schema.Array(Region) });

const RunnerEnvValue = Schema.Union([
	Schema.Struct({ string: Schema.String }),
	// `pinned_version` is null while the pool takes the latest version, and set after a rollback.
	Schema.Struct({ secret: Schema.Struct({ name: Schema.String, pinned_version: Schema.optional(Schema.NullOr(Schema.Number)) }) }),
]);
export type RunnerEnvValue = typeof RunnerEnvValue.Type;

const Pool = Schema.Struct({
	build_id: Schema.NullOr(Schema.String),
	cidr_allowlist: Schema.Array(Schema.String),
	env: Schema.optional(Schema.Record(Schema.String, RunnerEnvValue)),
	endpoints: Schema.Struct({ public: Schema.NullOr(Schema.String) }),
	status: Schema.Struct({
		// The user must act on `message`, such as fixing the deployed build.
		action_needed: Schema.optional(Schema.Boolean),
		fault: Schema.NullOr(Schema.String),
		message: Schema.NullOr(Schema.String),
		replicas: Schema.NullOr(Schema.Struct({ desired: Schema.Number, ready: Schema.Number, updated: Schema.Number })),
		state: Schema.String,
		// When the pool entered `state`, in milliseconds since the epoch. Null while Rivet Cloud has not observed it.
		state_since: Schema.optional(Schema.NullOr(Schema.Number)),
	}),
});
export type RivetPool = typeof Pool.Type;

export interface PoolUpdate {
	build_id: string;
	cidr_allowlist: readonly string[];
	// Replaces the pool's variables when sent, and keeps them when left out.
	env?: Record<string, RunnerEnvValue>;
	machine_type?: string;
	node_count?: number;
}

// `domain` is the host of the cluster's Engine API, and `admin_token` is its Engine token.
const Cluster = Schema.Struct({ admin_token: Schema.optional(Schema.NullOr(Schema.String)), domain: Schema.String });
export type RivetCluster = typeof Cluster.Type;

const Secrets = Schema.Struct({ items: Schema.Array(Schema.Struct({ name: Schema.String })) });
const SecretRollout = Schema.Struct({ changed: Schema.Boolean, latest_version: Schema.Number, name: Schema.String });

const ApiErrorBody = Schema.Struct({
	errors: Schema.optional(Schema.Array(Schema.Struct({ field: Schema.optional(Schema.String), message: Schema.String }))),
	message: Schema.String,
});

const requestTimeoutMs = 60_000;
// A stalled upload fails instead of waiting forever.
const uploadStallMs = 5 * 60_000;
// A dropped connection or an overloaded server gets two more tries, 1 s and 3 s later, as slow
// links drop large uploads.
const retryPolicy = Schedule.max([Schedule.exponential("1 second", 3), Schedule.recurs(2)]);
const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);

type CloudFailure = RivetCloudError | CredentialsError;

export interface UploadEvents {
	// Bytes of the current attempt that left the file, and the attempt's age.
	readonly progress?: (sent: number, elapsedMs: number) => void;
	readonly retry?: (reason: string, attempt: number, waitMs: number) => Effect.Effect<void>;
}

export interface RivetCloudClient {
	readonly completeBuild: (buildId: string) => Effect.Effect<void, CloudFailure>;
	readonly createBuild: (body: { content_length: number; content_md5: string; image: string }) => Effect.Effect<{ build_id: string; upload_url: string }, CloudFailure>;
	readonly getBuild: (buildId: string) => Effect.Effect<RivetBuild, CloudFailure>;
	readonly getCluster: () => Effect.Effect<RivetCluster, CloudFailure>;
	// Undefined when the pool does not exist yet.
	readonly getPool: (region: string, pool: string) => Effect.Effect<RivetPool | undefined, CloudFailure>;
	readonly listRegions: () => Effect.Effect<readonly RivetRegion[], CloudFailure>;
	// Names only. The Cloud API never returns a secret's value.
	readonly listSecrets: () => Effect.Effect<readonly string[], CloudFailure>;
	readonly putPool: (region: string, pool: string, body: PoolUpdate) => Effect.Effect<RivetPool, CloudFailure>;
	// Stores the value as the secret's next version, creating it, and rolls every pool that names it.
	// The latest value again changes nothing.
	readonly rolloutSecret: (name: string, value: string) => Effect.Effect<{ changed: boolean; latest_version: number }, CloudFailure>;
	// Sends the file to a build's signed upload URL.
	readonly upload: (uploadUrl: string, path: string, size: number, md5: string, events?: UploadEvents) => Effect.Effect<void, RivetCloudError>;
}

export interface RivetCloudShape {
	readonly connect: (connection: CloudConnection) => RivetCloudClient;
}

export class RivetCloud extends Context.Service<RivetCloud, RivetCloudShape>()("open-orange/RivetCloud") {}

export const rivetCloudLayer: Layer.Layer<RivetCloud> = Layer.succeed(RivetCloud, RivetCloud.of({ connect: connectRivetCloud }));

// Why one attempt did not get a usable answer.
type SendFailure = { readonly _tag: "Unreachable"; readonly cause: unknown } | { readonly _tag: "Transient"; readonly response: Response };

export function connectRivetCloud(connection: CloudConnection): RivetCloudClient {
	const cluster = encodeURIComponent(connection.cluster);
	const token = (force: boolean): Effect.Effect<string, CredentialsError> =>
		// A token error, such as an expired session, already says what failed and what to do.
		attempt(() => connection.token(force), (message) => new CredentialsError({ message }));

	const call = <S extends Schema.Decoder<unknown>>(
		action: string,
		method: "GET" | "POST" | "PUT",
		path: string,
		schema: S,
		options: { body?: unknown; forbiddenHint?: string; missingIsUndefined?: boolean } = {},
	): Effect.Effect<S["Type"] | undefined, CloudFailure> =>
		Effect.gen(function* () {
			const url = new URL(`/v2/clusters/${cluster}${path}`, connection.apiUrl);
			const { body } = options;
			let attempts = 0;
			const send = (bearer: string): Effect.Effect<Response, SendFailure> =>
				Effect.suspend(() => {
					attempts += 1;
					return Effect.tryPromise({
						catch: (cause): SendFailure => ({ _tag: "Unreachable", cause }),
						try: (signal) =>
							fetch(url, {
								...(body === undefined ? {} : { body: JSON.stringify(body) }),
								headers: {
									authorization: `Bearer ${bearer}`,
									...(body === undefined ? {} : { "content-type": "application/json" }),
									...(connection.organization === undefined ? {} : { "x-rivet-organization": connection.organization }),
								},
								method,
								signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
							}),
					});
				}).pipe(
					Effect.flatMap((response) =>
						transientStatuses.has(response.status) ? Effect.fail<SendFailure>({ _tag: "Transient", response }) : Effect.succeed(response),
					),
				);
			// A POST can reach Rivet Cloud and lose only its answer, and sending it again would create a
			// second build or roll a secret twice. So only GET and PUT, which repeat safely, are retried.
			const reach = (bearer: string): Effect.Effect<Response, RivetCloudError> => {
				attempts = 0;
				const once = send(bearer);
				const tried = method === "POST"
					? once
					: once.pipe(
							Effect.retry(
								retryPolicy.pipe(
									Schedule.setInputType<SendFailure>(),
									Schedule.tap(({ input }) => Effect.promise(async () => void (await (input._tag === "Transient" ? input.response.body?.cancel() : undefined)))),
								),
							),
						);
				return tried.pipe(
					Effect.catch((failure) => {
						// The last answer of an overloaded server is still an answer, which `apiError` describes.
						if (failure._tag === "Transient") return Effect.succeed(failure.response);
						const tries = attempts > 1 ? ` after ${attempts} attempts` : "";
						// A network failure is the machine's or Rivet Cloud's, not a bug in Orange.
						return Effect.fail(
							new RivetCloudError({
								message: `Failed to ${action}${tries}. Couldn't reach Rivet Cloud at ${url.origin}: ${causeOf(failure.cause)}`,
								reportable: false,
							}),
						);
					}),
				);
			};
			let bearer = yield* token(false);
			let response = yield* reach(bearer);
			// A login token can expire between the check and the call, so retry once with a new one.
			if (response.status === 401) {
				const refreshed = yield* token(true);
				if (refreshed !== bearer) {
					bearer = refreshed;
					response = yield* reach(refreshed);
				}
			}
			const text = yield* Effect.promise(() => response.text());
			if (response.status === 404 && options.missingIsUndefined === true) return undefined;
			if (!response.ok) return yield* Effect.fail(apiError(action, connection.cluster, response.status, text, bearer, options.forbiddenHint));
			if (text.length === 0) return undefined;
			let json: unknown;
			try {
				json = JSON.parse(text);
			} catch {
				return yield* Effect.fail(
					new RivetCloudError({ message: `Failed to ${action}. Rivet Cloud returned a response that is not JSON: ${text.slice(0, 200)}`, reportable: true, status: response.status }),
				);
			}
			return yield* Schema.decodeUnknownEffect(schema)(json).pipe(
				Effect.mapError(
					(error) =>
						new RivetCloudError({ message: `Failed to ${action}. Rivet Cloud returned an unexpected response: ${error.message}`, reportable: true, status: response.status }),
				),
			);
		});

	const required = <A>(action: string, value: Effect.Effect<A | undefined, CloudFailure>): Effect.Effect<A, CloudFailure> =>
		Effect.flatMap(value, (result) =>
			result === undefined
				? Effect.fail(new RivetCloudError({ message: `Failed to ${action}. Rivet Cloud returned an empty response.`, reportable: true }))
				: Effect.succeed(result),
		);
	const poolPath = (region: string, pool: string): string => `/regions/${encodeURIComponent(region)}/runner-pools/${encodeURIComponent(pool)}`;

	return {
		completeBuild: Effect.fn("RivetCloud.completeBuild")(function* (buildId: string) {
			yield* call(`complete build ${buildId}`, "POST", `/builds/${encodeURIComponent(buildId)}/complete`, Schema.Unknown);
		}),
		createBuild: Effect.fn("RivetCloud.createBuild")(function* (body: { content_length: number; content_md5: string; image: string }) {
			const action = `register a build on cluster ${connection.cluster}`;
			return yield* required(action, call(action, "POST", "/builds", CreatedBuild, { body }));
		}),
		getBuild: Effect.fn("RivetCloud.getBuild")(function* (buildId: string) {
			const action = `read build ${buildId}`;
			return yield* required(action, call(action, "GET", `/builds/${encodeURIComponent(buildId)}`, Build));
		}),
		getCluster: Effect.fn("RivetCloud.getCluster")(function* () {
			const action = `read cluster ${connection.cluster}`;
			return yield* required(action, call(action, "GET", "", Cluster));
		}),
		getPool: Effect.fn("RivetCloud.getPool")(function* (region: string, pool: string) {
			return yield* call(`read pool ${pool} in region ${region}`, "GET", poolPath(region, pool), Pool, { missingIsUndefined: true });
		}),
		listRegions: Effect.fn("RivetCloud.listRegions")(function* () {
			const action = `list the regions of cluster ${connection.cluster}`;
			return (yield* required(action, call(action, "GET", "/regions", Regions))).items;
		}),
		listSecrets: Effect.fn("RivetCloud.listSecrets")(function* () {
			const action = `list the secrets of cluster ${connection.cluster}`;
			return (yield* required(action, call(action, "GET", "/secrets", Secrets))).items.map((item) => item.name);
		}),
		putPool: Effect.fn("RivetCloud.putPool")(function* (region: string, pool: string, body: PoolUpdate) {
			const action = `roll out pool ${pool} in region ${region}`;
			// A cluster token can update a pool but not create one, and a login token can do both.
			const forbiddenHint = `Create pool ${pool} in the dashboard at https://dashboard.rivet.dev, or deploy once after \`orange login\`.`;
			return yield* required(action, call(action, "PUT", poolPath(region, pool), Pool, { body, forbiddenHint }));
		}),
		rolloutSecret: Effect.fn("RivetCloud.rolloutSecret")(function* (name: string, value: string) {
			const action = `roll out secret ${name}`;
			return yield* required(action, call(action, "POST", "/secrets/rollout", SecretRollout, { body: { name, value } }));
		}),
		upload: Effect.fn("RivetCloud.upload")(function* (uploadUrl: string, path: string, size: number, md5: string, events: UploadEvents = {}) {
			let attempts = 0;
			const once = Effect.suspend(() => {
				attempts += 1;
				return Effect.promise((signal) => uploadOnce(new URL(uploadUrl), path, size, md5, events, signal));
			}).pipe(Effect.flatMap((failure) => (failure === undefined ? Effect.void : Effect.fail(failure))));
			// Sent again to the same signed URL when the connection drops or storage answers with a
			// transient error. The filter runs before `tap`, so only a retry that happens is reported.
			yield* once.pipe(
				Effect.retry(
					retryPolicy.pipe(
						Schedule.setInputType<UploadFailure>(),
						Schedule.while(({ input }) => input.transient),
						Schedule.tap(({ attempt, duration, input }) => events.retry?.(input.reason, attempt, Duration.toMillis(duration)) ?? Effect.void),
					),
				),
				Effect.mapError((failure) =>
					failure.transient
						? // A failure after the last attempt is the network's or storage's, not a bug in Orange.
							new RivetCloudError({
								message: `Failed to upload the image after ${attempts} attempts. ${failure.reason} Check the connection, then deploy again.`,
								reportable: false,
								...(failure.status === undefined ? {} : { status: failure.status }),
							})
						: new RivetCloudError({
								message: `Failed to upload the image. ${failure.reason}`,
								reportable: true,
								...(failure.status === undefined ? {} : { status: failure.status }),
							}),
				),
			);
		}),
	};
}

function sentence(text: string): string {
	return /[.!?]$/.test(text) ? text : `${text}.`;
}

// Rivet Cloud errors are `{ _tag, message, errors? }`. The token is never part of the message.
// A rejected token, a missing permission, or a plan limit is for the user to fix, not a bug in Orange.
// `forbiddenHint` replaces the 403 advice for a call that runs after the token already reached the cluster.
function apiError(action: string, cluster: string, status: number, text: string, token: string, forbiddenHint?: string): RivetCloudError {
	let parsed: typeof ApiErrorBody.Type | undefined;
	try {
		parsed = Schema.decodeUnknownOption(ApiErrorBody)(JSON.parse(text)).pipe((option) => (option._tag === "Some" ? option.value : undefined));
	} catch {
		parsed = undefined;
	}
	const reason = parsed?.message ?? (text.trim().slice(0, 200) || `HTTP ${status}`);
	const refused = (message: string): RivetCloudError => new RivetCloudError({ message, reportable: false, status });
	if (status === 401 && token.startsWith("admin_")) {
		return refused(`Couldn't ${action}. This is a cluster admin token (admin_...), which is for the Rivet Engine, not the Rivet Cloud API. Run \`orange login\`, or pass a Rivet Cloud token with --token or RIVET_CLOUD_TOKEN.`);
	}
	if (status === 404 && /^cluster\b.*\bnot found/i.test(reason)) {
		return refused(`Couldn't ${action}. ${sentence(reason)} If the cluster exists, this token may belong to another organization. Check --token, RIVET_CLOUD_TOKEN, and the token saved in ~/.rivet/credentials, or run \`orange login\`.`);
	}
	if (status === 401) {
		return refused(`Couldn't ${action}. Rivet Cloud rejected the token: ${reason}\nPass a valid Rivet Cloud token with --token or RIVET_CLOUD_TOKEN. Or run \`orange login\`.`);
	}
	if (status === 403 && forbiddenHint !== undefined) return refused(`Couldn't ${action}. ${sentence(reason)}\n${forbiddenHint}`);
	if (status === 403) {
		return refused(`Couldn't ${action}. The token has no access to cluster ${cluster}: ${reason}\nUse a token from the organization that owns the cluster.`);
	}
	if (status === 402) {
		return refused(`Couldn't ${action}. The organization's plan or payment method does not cover it: ${reason}\nAdd a payment method or change the plan at https://dashboard.rivet.dev.`);
	}
	const fields = (parsed?.errors ?? []).map((error) => `\n  ${error.field === undefined ? "" : `${error.field}: `}${error.message}`);
	return new RivetCloudError({ message: `Failed to ${action} (HTTP ${status}): ${reason}${fields.join("")}`, reportable: true, status });
}

interface UploadFailure {
	readonly reason: string;
	readonly status?: number;
	readonly transient: boolean;
}

// Sends exactly `size` bytes with their Content-MD5, as the upload URL requires. The file
// streams from disk, so a large image is never in memory. `fetch` would send a streamed
// body chunked, without a Content-Length. Resolves to the failure, or undefined on success.
function uploadOnce(url: URL, path: string, size: number, md5: string, events: UploadEvents, signal: AbortSignal): Promise<UploadFailure | undefined> {
	const send = url.protocol === "https:" ? httpsRequest : httpRequest;
	return new Promise((resolveUpload) => {
		const file = createReadStream(path);
		let settled = false;
		const settle = (result: UploadFailure | undefined): void => {
			if (settled) return;
			settled = true;
			file.destroy();
			// A failed attempt must not keep its socket for the next one.
			if (result !== undefined) request.destroy();
			resolveUpload(result);
		};
		const fail = (error: unknown): void => settle({ reason: `The connection failed: ${sentence(causeOf(error))}`, transient: true });
		const request = send(url, { headers: { "content-length": size, "content-md5": md5 }, method: "PUT", signal }, (response: IncomingMessage) => {
			let body = "";
			response.setEncoding("utf8");
			response.on("data", (chunk: string) => {
				if (body.length < 4096) body += chunk;
			});
			response.on("error", fail);
			response.on("end", () => {
				const status = response.statusCode ?? 0;
				if (status >= 200 && status < 300) settle(undefined);
				else settle({ reason: describeStorageError(status, body), status, transient: transientStatuses.has(status) });
			});
		});
		request.on("error", fail);
		request.setTimeout(uploadStallMs, () => request.destroy(new Error("the upload stalled for 5 minutes")));
		const startedAt = Date.now();
		let sent = 0;
		file.on("data", (chunk) => {
			sent += chunk.length;
			events.progress?.(sent, Date.now() - startedAt);
		});
		file.on("error", (error) => request.destroy(error));
		file.pipe(request);
	});
}

// S3 and GCS signed URLs answer with `<Error><Code>…</Code><Message>…</Message></Error>`. Their front
// end answers some failures, such as a timed-out upload, with an HTML page, which is never printed.
function describeStorageError(status: number, body: string): string {
	const code = /<Code>([^<]*)<\/Code>/.exec(body)?.[1];
	const message = /<Message>([^<]*)<\/Message>/.exec(body)?.[1];
	if (code !== undefined || message !== undefined) {
		return sentence(`Storage answered HTTP ${status} ${code ?? ""}: ${message ?? "no message"}`.replace(" :", ":"));
	}
	if (status === 408) return "Storage stopped receiving it and timed the upload out (HTTP 408).";
	const text = body.trim();
	return sentence(`Storage answered HTTP ${status}${text.length > 0 && !text.startsWith("<") ? `: ${text.slice(0, 200)}` : ""}`);
}

function causeOf(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const cause: unknown = error.cause;
	return cause instanceof Error ? `${error.message} (${cause.message})` : error.message;
}
