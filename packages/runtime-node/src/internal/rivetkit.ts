import type { IncomingHttpHeaders } from "node:http";
import { STATUS_CODES } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { fetch as undiciFetch, Headers as UndiciHeaders, type RequestInit } from "undici";

import {
	actorGatewayRequest,
	actorGatewayToken,
	actorGatewayWebSocket,
	actorTokenDurationSeconds,
	type IssuedActorToken,
} from "./actor-gateway-tokens.js";
import { rivetControlCredential, rivetToken } from "./rivet-credentials.js";
import { durableStreamActorName } from "./durable-stream.js";
import { servicesPoolName, startServices, type ServicesProcess } from "./services-process.js";
import { startOutboundWork } from "./outbound-work.js";
import { connectDirectlyToRivetEngine, workerFetchDispatcher } from "./worker-fetch-dispatcher.js";
import {
	decodeGatewayActionError,
	decodeGatewayActionResponse,
	encodeGatewayActionRequest,
} from "./gateway-action.js";
import {
	assertPinnedRivetKitBuild,
	type InstalledRivetKitBuild,
} from "./rivetkit-build.js";
import { isRecord } from "../bindings/unknown-values.js";

export interface RivetWebSocket {
	addEventListener(
		type: string,
		listener: (event: unknown) => void | Promise<void>,
	): void;
	binaryType: "arraybuffer" | "blob";
	close(code?: number, reason?: string): void;
	readonly readyState: number;
	removeEventListener(
		type: string,
		listener: (event: unknown) => void | Promise<void>,
	): void;
	send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void;
}

export interface RivetActorConnection {
	readonly id: string;
	readonly isHibernatable: boolean;
	state: unknown;
}

export type RivetSqliteBindings = unknown[] | Record<string, unknown>;

export interface RivetSqliteExecuteResult {
	columns: string[];
	rows: unknown[][];
	changes: number;
	lastInsertRowId?: number | null;
}

export interface RivetSynchronousSqliteExecutor {
	execSync(
		sql: string,
		callback?: (row: unknown[], columns: string[]) => void,
	): void;
	executeSync(
		sql: string,
		params?: RivetSqliteBindings,
	): RivetSqliteExecuteResult;
}

export interface RivetSynchronousSqliteTransaction
	extends RivetSynchronousSqliteExecutor {
	commitSync(): void;
	rollbackSync(): void;
}

export interface RivetSqliteDatabase extends RivetSynchronousSqliteExecutor {
	beginTransactionSync(
		timeoutMs?: number,
		name?: string,
	): RivetSynchronousSqliteTransaction;
	/** Ticket of the latest local commit. Synchronous writes return before they are durable. */
	commitTicket(): number;
	/** Resolves once `ticket` and every earlier commit are durable. Rejects once the database broke. */
	whenDurable(ticket: number): Promise<void>;
	/** Restarts the actor from durable state; every later write fails. */
	abortGeneration?(reason: string): void;
	/**
	 * Begins a transaction with a plain `BEGIN` statement instead of RivetKit's coordinated
	 * transaction. Its statements run through `executeSync`, which RivetKit runs on the calling
	 * thread when the database is idle; see retryingSqliteDatabase().
	 */
	beginManualTransactionSync?(): RivetSynchronousSqliteTransaction;
}

// RivetKit 3.1.2-rc.2 raises these from a SQLite call while its background flush holds the writer,
// where earlier releases blocked until the writer was free. The flush finishes on RivetKit's own
// threads, so a synchronous caller blocks and retries, as before.
const retryableSqliteCodes = new Set(["writer_busy", "storage_overloaded"]);
export const sqliteBusyTimeoutSetting = "ORANGE_SQLITE_BUSY_TIMEOUT_MS";
// The wait blocks the whole Node.js thread, so it stays short: long enough for a flush to finish,
// and short enough that a stuck writer fails the call instead of freezing every other object.
const defaultSqliteBusyTimeoutMs = 1_000;
const maxSqliteBusyBackoffMs = 50;
const busyWait = new Int32Array(new SharedArrayBuffer(4));

export class SqliteBusyTimeoutError extends Error {
	override name = "SqliteBusyTimeoutError";
	constructor(timeoutMs: number, cause: unknown) {
		super(
			`The actor's SQLite writer stayed busy for ${timeoutMs} ms, the limit. Set ${sqliteBusyTimeoutSetting} to raise it.`,
			{ cause },
		);
	}
}

function isRetryableSqliteError(error: unknown): boolean {
	return (
		isRecord(error) &&
		error.group === "sqlite" &&
		typeof error.code === "string" &&
		retryableSqliteCodes.has(error.code)
	);
}

function sqliteBusyTimeoutMs(): number {
	const raw = process.env[sqliteBusyTimeoutSetting];
	if (raw === undefined || raw === "") return defaultSqliteBusyTimeoutMs;
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new RangeError(`${sqliteBusyTimeoutSetting} must be a positive integer of milliseconds. Got: ${JSON.stringify(raw)}`);
	}
	return value;
}

function isWriterBusyError(error: unknown): boolean {
	return isRecord(error) && error.group === "sqlite" && error.code === "writer_busy";
}

function retrySqliteBusy<Result>(
	run: () => Result,
	timeoutMs: number,
	retryable: (error: unknown) => boolean = isRetryableSqliteError,
): Result {
	const started = performance.now();
	for (let backoffMs = 1; ; backoffMs = Math.min(backoffMs * 2, maxSqliteBusyBackoffMs)) {
		try {
			return run();
		} catch (error: unknown) {
			if (!retryable(error)) throw error;
			const left = timeoutMs - (performance.now() - started);
			if (left <= 0) throw new SqliteBusyTimeoutError(timeoutMs, error);
			Atomics.wait(busyWait, 0, 0, Math.min(backoffMs, left));
		}
	}
}

/**
 * Retries each synchronous call outside a transaction that finds the SQLite writer busy or storage
 * overloaded, up to `timeoutMs` in total.
 */
export function retryingSqliteDatabase(
	database: RivetSqliteDatabase,
	timeoutMs = sqliteBusyTimeoutMs(),
): RivetSqliteDatabase {
	const retry = <Result>(run: () => Result): Result => retrySqliteBusy(run, timeoutMs);
	const retrying: RivetSqliteDatabase = {
		execSync: (sql, callback) => retry(() => database.execSync(sql, callback)),
		executeSync: (sql, params) => retry(() => database.executeSync(sql, params)),
		// A statement in an open transaction is not retried: a failed commit inside it rolls the
		// whole transaction back, so only its owner can run it again.
		beginTransactionSync: (transactionTimeoutMs, name) =>
			retry(() => database.beginTransactionSync(transactionTimeoutMs, name)),
		commitTicket: () => database.commitTicket(),
		whenDurable: (ticket) => database.whenDurable(ticket),
		beginManualTransactionSync: () => {
			retry(() => database.executeSync("BEGIN"));
			// RivetKit refuses `writer_busy` before a statement runs, for example while a coordinated
			// transaction checks the connection state, so retrying it cannot run a statement twice.
			// Other refusals can come from SQLite mid-statement, which may roll the transaction back,
			// so they reach the owner as RivetKit's coordinated transactions surface them.
			const retryWriterBusy = <Result>(run: () => Result): Result =>
				retrySqliteBusy(run, timeoutMs, isWriterBusyError);
			return {
				execSync: (sql, callback) => retryWriterBusy(() => database.execSync(sql, callback)),
				executeSync: (sql, params) => retryWriterBusy(() => database.executeSync(sql, params)),
				commitSync: () => {
					retryWriterBusy(() => database.executeSync("COMMIT"));
				},
				rollbackSync: () => {
					retryWriterBusy(() => database.executeSync("ROLLBACK"));
				},
			};
		},
	};
	const abortGeneration = database.abortGeneration?.bind(database);
	if (abortGeneration !== undefined) retrying.abortGeneration = abortGeneration;
	return retrying;
}

export interface RivetNativeDatabaseProvider {
	open(actorId: string): Promise<RivetSqliteDatabase>;
}

export interface RivetDatabaseProviderContext {
	actorId: string;
	nativeDatabaseProvider?: RivetNativeDatabaseProvider;
}

// RivetKit opens an actor's SQLite in deferred-commit mode only when its database provider carries
// this symbol. Deferred commits return before writes are durable, which is safe here because the
// Durable Object output gate waits on `whenDurable()`. Other actors keep durable-on-return commits.
// https://github.com/rivet-dev/rivet/blob/a00b07f483aa3fb07ab403614bcb79d7a8be0322/rivetkit-typescript/packages/rivetkit/src/registry/native.ts#L4020-L4046
export const rivetSqliteDeferredCommits = Symbol.for(
	"rivetkit.sqlite.deferredCommits",
);

export interface RivetDatabaseProvider {
	readonly [rivetSqliteDeferredCommits]?: true;
	createClient(
		context: RivetDatabaseProviderContext,
	): Promise<RivetSqliteDatabase>;
	onMigrate(client: RivetSqliteDatabase): void | Promise<void>;
}

export interface RivetActorRequestContext {
	actorId?: string;
	conn?: RivetActorConnection;
	conns?: ReadonlyMap<string, RivetActorConnection>;
	db?: RivetSqliteDatabase;
	destroy?(): void;
	/** RivetKit's forks behind this actor, oldest first. On a fork's first start it already ends with that fork, before `onFork` runs. */
	forkChain?: readonly { readonly actorId: string; readonly forkedAt: number; readonly key: readonly string[] }[];
	keepAwake?<Value>(promise: Promise<Value>): Promise<Value>;
	key?: string[];
	request?: Request;
	schedule?: RivetActorSchedule;
	sleep?(): void;
	vars: unknown;
	waitUntil?(promise: Promise<unknown>): void;
}

export interface RivetScheduledEventInfo {
	action: string;
	args: unknown[];
	id: string;
	runAt: number;
}

export interface RivetScheduledFireInfo {
	firedAt: number;
	id: string;
	kind: "at" | "cron" | "every";
	name?: string;
	scheduledAt: number;
}

export interface RivetActorSchedule {
	at(timestamp: number, action: string, ...args: unknown[]): Promise<string>;
	cancel(id: string): Promise<boolean>;
	list(): Promise<RivetScheduledEventInfo[]>;
}

export interface RivetCronSetOptions {
	action: string;
	args?: unknown[];
	expression: string;
	name: string;
	timezone?: string;
}

export interface RivetCronJobInfo {
	name: string;
	nextRunAt: number;
}

// RivetKit cron jobs. A due job calls `action` with `args` and then a
// RivetScheduledFireInfo of kind "cron".
// https://github.com/rivet-dev/rivet/blob/a00b07f483aa3fb07ab403614bcb79d7a8be0322/rivetkit-typescript/packages/rivetkit/src/actor/config.ts#L125-L153
// https://github.com/rivet-dev/rivet/blob/a00b07f483aa3fb07ab403614bcb79d7a8be0322/rivetkit-typescript/packages/rivetkit/src/registry/native.ts#L5556-L5571
export interface RivetActorCron {
	delete(name: string): Promise<boolean>;
	list(): Promise<RivetCronJobInfo[]>;
	set(options: RivetCronSetOptions): Promise<void>;
}

export type RivetActorAction = (
	context: RivetActorRequestContext,
	...args: unknown[]
) => unknown | Promise<unknown>;

export interface RivetActorDefinitionInput {
	actions: Readonly<Record<string, RivetActorAction>>;
	db: RivetDatabaseProvider;
	createVars(context?: RivetActorRequestContext): unknown | Promise<unknown>;
	onRequest(
		context: RivetActorRequestContext,
		request: Request,
	): Response | Promise<Response>;
	onDestroy?(context: RivetActorRequestContext): void | Promise<void>;
	onDisconnect?(
		context: RivetActorRequestContext,
		connection: RivetActorConnection,
	): void | Promise<void>;
	onSleep?(context: RivetActorRequestContext): void | Promise<void>;
	onWebSocket(
		context: RivetActorRequestContext,
		webSocket: RivetWebSocket,
	): void | Promise<void>;
	// Runs once, when the actor is created with its input, before createVars.
	onCreate?(context: RivetActorRequestContext, input: unknown): Promise<void>;
	// Runs once instead of onCreate, when the actor is a fork of another actor, before createVars.
	onFork?(context: RivetActorRequestContext, fork: RivetActorFork): Promise<void>;
	options: {
		actionTimeout?: number;
		canHibernateWebSocket: boolean;
		createVarsTimeout?: number;
		name?: string;
		sleepTimeout?: number;
	};
}

// Rivet runs cron and alarm fires as actions. Its default 60 second action timeout rejects the
// fire without stopping the handler, and the actor can then sleep and close its database under
// it. Orange sets no limit on these handlers, so this is the largest timeout a timer can hold.
export const unlimitedActionTimeoutMs = 2 ** 31 - 1;

/** The fork that a forked actor's `onFork` runs for. */
export interface RivetActorFork {
	/** The source actor's ID. */
	readonly actorId: string;
	/** The source actor's key. */
	readonly key?: readonly string[];
	/** When the fork was made, in milliseconds since the epoch. */
	readonly forkedAt?: number;
	/** The `input` passed to the fork. It comes from the caller, so validate it. */
	readonly input: unknown;
}

export interface RivetActorDefinition {
	readonly config: {
		readonly actions: Readonly<Record<string, unknown>>;
		readonly createVars: RivetActorDefinitionInput["createVars"];
		readonly db: RivetActorDefinitionInput["db"];
		readonly onRequest: RivetActorDefinitionInput["onRequest"];
		readonly onDestroy?: RivetActorDefinitionInput["onDestroy"];
		readonly onDisconnect?: RivetActorDefinitionInput["onDisconnect"];
		readonly onSleep?: RivetActorDefinitionInput["onSleep"];
		readonly onWebSocket: RivetActorDefinitionInput["onWebSocket"];
		readonly options: RivetActorDefinitionInput["options"];
	};
}

// A message that `nextBatch({ completable: true })` returned. It stays in the
// actor's queue storage until `complete()` resolves.
export interface RivetCompletableQueueMessage {
	readonly body: unknown;
	readonly name: string;
	complete(): Promise<void>;
}

export interface RivetActorQueue {
	nextBatch(options: {
		completable: true;
		count: number;
		names: readonly string[];
		signal?: AbortSignal;
		timeout?: number;
	}): Promise<RivetCompletableQueueMessage[]>;
	send(name: string, body: unknown): Promise<unknown>;
	waitForAvailable(
		names: readonly string[],
		options?: { signal?: AbortSignal },
	): Promise<void>;
}

// RivetKit's raw SQLite client from `rivetkit/db`. `execute` binds positional `?` parameters.
export interface RivetRawDatabase {
	execute(query: string, ...args: unknown[]): Promise<Record<string, unknown>[]>;
	transaction<T>(callback: (tx: RivetRawDatabase) => Promise<T> | T): Promise<T>;
}

export type RivetRawDatabaseProvider = object;

export interface RivetInternalActorSchedule {
	after(durationMs: number, action: string, ...args: unknown[]): Promise<string>;
}

// The context RivetKit passes to the actions and the `run` handler of an
// OpenOrange internal actor.
export interface RivetInternalActorContext<State = Record<string, unknown>> {
	readonly abortSignal: AbortSignal;
	readonly cron: RivetActorCron;
	// Present when the definition sets `db`.
	readonly db: RivetRawDatabase;
	// Destroys the actor after the current action returns.
	destroy(): void;
	readonly key: readonly string[];
	readonly queue: RivetActorQueue;
	readonly schedule: RivetInternalActorSchedule;
	state: State;
}

export type RivetInternalActorAction<State = Record<string, unknown>> = (
	context: RivetInternalActorContext<State>,
	...args: unknown[]
) => unknown;

// Internal actors are plain RivetKit actors that OpenOrange defines itself,
// without the Durable Object shim. They use RivetKit features the shim does not
// expose, such as `run` loops, actor queues, and cron jobs.
export interface RivetInternalActorDefinitionInput<State> {
	actions: Readonly<Record<string, RivetInternalActorAction<State>>>;
	createState?(context: unknown, input: unknown): State | Promise<State>;
	db?: RivetRawDatabaseProvider;
	// Runs once, when the actor is created with its input.
	onCreate?(context: RivetInternalActorContext<State>, input: unknown): Promise<void>;
	options?: {
		actionTimeout?: number;
		sleepTimeout?: number;
		maxQueueMessageSize?: number;
		maxQueueSize?: number;
		maxSchedules?: number;
		name?: string;
	};
	queues?: Readonly<Record<string, object>>;
	run?(context: RivetInternalActorContext<State>): Promise<void>;
}

export interface RivetInternalActorDefinition {
	readonly config: {
		readonly actions: Readonly<Record<string, unknown>>;
	};
}

export interface RivetRegistry {
	// RivetKit's Prometheus metrics for this runner.
	prometheusMetrics(): Promise<Response>;
	shutdown(): Promise<void>;
	startAndWait(): Promise<void>;
}

// The registry that the pinned RivetKit's `setup()` returns.
interface RivetKitRegistry {
	routes: { prometheusMetrics(request?: Request): Promise<Response> };
	shutdown(): Promise<void>;
	startAndWait(): Promise<void>;
}

// The methods of the pinned RivetKit `ActorHandleRaw` that Orange calls. Orange
// keeps this narrow view because importing RivetKit's declarations pulls in its
// wasm and Standard Schema types. The pinned webSocket() returns a standard WebSocket.
// https://github.com/rivet-dev/rivet/blob/a00b07f483aa3fb07ab403614bcb79d7a8be0322/rivetkit-typescript/packages/rivetkit/src/client/actor-handle.ts
export interface RivetActorHandle {
	/**
	 * Calls an action. With `sendOnce`, it is sent again only on a rejection that comes before the
	 * actor took it (`actor.not_found`, `actor.starting`, `actor.destroying`): RivetKit does not
	 * resend it, and every other error, such as `actor.dropped_reply`, reaches the caller.
	 */
	action(options: { args: unknown[]; name: string; sendOnce?: boolean; signal?: AbortSignal }): Promise<unknown>;
	/** Sends a request. With `sendOnce`, it is never sent again, whatever Rivet answers. */
	fetch(request: Request, options?: { sendOnce?: boolean }): Promise<Response>;
	webSocket(path: string): Promise<RivetWebSocket>;
}

// Rivet stateless handles route fetch() and webSocket() to the same resolved
// actor query, which lets Orange keep both private RPC transports actor-local.
// https://github.com/rivet-dev/actors/blob/512d245b8dc28234e1b029747c9284f06be964dc/rivetkit-typescript/packages/rivetkit/src/client/actor-handle.ts#L618-L700
// https://github.com/rivet-dev/actors/blob/512d245b8dc28234e1b029747c9284f06be964dc/rivetkit-typescript/packages/rivetkit/src/client/actor-handle.ts#L902-L925

export interface RivetActorClient {
	// Creates the actor and fails when one with this key already exists.
	create(
		actorName: string,
		key: readonly string[],
		input?: unknown,
	): Promise<RivetActorHandle>;
	dispose(): Promise<void>;
	/**
	 * Whether an actor has the key, without creating one. A call through `get()` to a missing
	 * actor retries for seconds before it fails; this answers in one request.
	 */
	exists(actorName: string, key: readonly string[]): Promise<boolean>;
	/**
	 * Forks the actor `sourceActorId` to a new actor with `key`, and returns its ID. The new actor
	 * starts on a copy of the source's storage as of its last durable commit and runs `onFork` with
	 * `input`. A key that is in use fails with `actor.duplicate_key`.
	 */
	fork(
		actorName: string,
		sourceActorId: string,
		key: readonly string[],
		input: unknown,
	): Promise<string>;
	/** The ID of the actor with the key. Fails with `actor.not_found` when none has it. */
	resolve(actorName: string, key: readonly string[]): Promise<string>;
	// Looks up an existing actor. Calls through the handle fail when it does not exist.
	get(actorName: string, key: readonly string[]): RivetActorHandle;
	getOrCreate(
		actorName: string,
		key: readonly string[],
		createWithInput?: unknown,
	): RivetActorHandle;
}

export interface CreateRivetActorClientOptions {
	endpoint: string;
	namespace: string;
	// The envoy pool that creates new actors. Defaults to RivetKit's default pool.
	poolName?: string;
}

export interface CreateRivetRegistryOptions {
	installedBuild?: InstalledRivetKitBuild;
	engineHost: string;
	enginePort: number;
	// An external Engine, such as `https://<namespace>:<token>@api.rivet.dev`.
	// With it, the registry starts no local Engine.
	endpoint?: string;
	namespace: string;
	// The envoy pool that serves this registry's actors.
	poolName?: string;
	// Start Rivet Services, which hosts Durable Streams, beside the local Engine.
	services?: { binaryPath: string; logDirectory: string };
	use: Readonly<
		Record<string, RivetActorDefinition | RivetInternalActorDefinition>
	>;
}

// The runtime takes RIVET_TOKEN out of the environment, so RivetKit gets it explicitly.
function tokenOption(): { token?: string } {
	const token = rivetToken();
	return token === undefined ? {} : { token };
}

function controlTokenOption(): { token?: string } {
	const token = rivetControlCredential();
	return token === undefined ? {} : { token };
}

// RivetKit rejects a namespace option when the endpoint URL already names one.
function namespaceOption(
	endpoint: string | undefined,
	namespace: string,
): { namespace?: string } {
	return endpoint !== undefined && new URL(endpoint).username.length > 0 ? {} : { namespace };
}

// The exports of the pinned RivetKit build that Orange calls. RivetKit's own
// declarations are generic over actor schemas, so Orange keeps these narrow views.
interface RivetKitModule {
	actor(input: RivetActorDefinitionInput): RivetActorDefinition;
	actor<State>(
		input: RivetInternalActorDefinitionInput<State>,
	): RivetInternalActorDefinition;
	setup(options: Record<string, unknown>): RivetKitRegistry;
}

interface RivetKitDbModule {
	db(options: {
		onMigrate(database: RivetRawDatabase): Promise<void>;
	}): RivetRawDatabaseProvider;
}


interface RivetKitClient {
	auth: {
		issueToken(options: {
			expiresIn: number;
			grants: { operations: string[]; resource: string; target: { id: string } }[];
		}): Promise<{ expiresAt: number; token: string }>;
	};
	create(
		actorName: string,
		key: string[],
		options?: { input: unknown },
	): Promise<RivetActorHandle & { resolve(): Promise<string> }>;
	dispose(): Promise<void>;
	fork(
		actorName: string,
		actorId: string,
		options: { input: unknown; key: string[] },
	): Promise<{ resolve(): Promise<string> }>;
	get(actorName: string, key: string[]): RivetActorHandle & { resolve(): Promise<string> };
	getForId(actorName: string, actorId: string): RivetActorHandle;
	getOrCreate(
		actorName: string,
		key: string[],
		options?: { createWithInput: unknown },
	): RivetActorHandle & { resolve(): Promise<string> };
}

interface RivetKitClientModule {
	createClient(options: Record<string, unknown>): RivetKitClient;
}

const requireFromOrange = createRequire(import.meta.url);
const hostNavigatorDescriptor = Object.getOwnPropertyDescriptor(
	globalThis,
	"navigator",
);

function loadRivetKitSpecifier<Module>(specifier: string): Module {
	const workerNavigatorDescriptor = Object.getOwnPropertyDescriptor(
		globalThis,
		"navigator",
	);
	try {
		if (hostNavigatorDescriptor === undefined) {
			Reflect.deleteProperty(globalThis, "navigator");
		} else {
			Object.defineProperty(globalThis, "navigator", hostNavigatorDescriptor);
		}
		// SAFETY: assertPinnedRivetKitBuild() checked that the installed RivetKit is the pinned
		// build, and the Module views above describe that build's exports. require() is untyped.
		return requireFromOrange(specifier) as Module;
	} finally {
		if (workerNavigatorDescriptor === undefined) {
			Reflect.deleteProperty(globalThis, "navigator");
		} else {
			Object.defineProperty(globalThis, "navigator", workerNavigatorDescriptor);
		}
	}
}

type WebSocketClass = new (
	url: string | URL,
	protocols?: string | string[],
	...rest: unknown[]
) => object;

let actorWebSocketsReady = false;

// RivetKit's client opens one WebSocket to the gateway for each Durable Object WebSocket, with the
// class that its loader picks once: the global WebSocket when there is one, and the `ws` package
// otherwise. Orange makes the loader pick a class that adds the actor's scoped token (see
// actorGatewayWebSocket()). Its base is `ws`: measured on Node.js 24.21 with 2,000 idle connections,
// the built-in WebSocket holds 35.6 KB of heap for each connection, and `ws` holds 3.6 KB. The loader
// is `dist/tsup/common/websocket.cjs`, which is not a package export, so its file is found beside
// the client's. Without `ws`, the base is the built-in WebSocket, and Orange warns once.
// https://github.com/rivet-dev/rivet/blob/a00b07f483aa3fb07ab403614bcb79d7a8be0322/rivetkit-typescript/packages/rivetkit/src/common/websocket.ts
function useTokenWebSocketsForActors(): void {
	if (actorWebSocketsReady) return;
	const clientEntrypoint = requireFromOrange.resolve("rivetkit/client");
	const loaderPath = join(dirname(clientEntrypoint), "..", "common", "websocket.cjs");
	// Without the loader, Durable Object WebSockets could not carry their actor's token.
	let loader: unknown;
	try {
		loader = requireFromOrange(loaderPath);
	} catch (error: unknown) {
		throw new Error(`OpenOrange needs RivetKit's WebSocket loader at ${loaderPath}`, { cause: error });
	}
	const importWebSocket = isRecord(loader) ? loader.importWebSocket : undefined;
	if (typeof importWebSocket !== "function") {
		throw new Error(`RivetKit's WebSocket loader at ${loaderPath} has no importWebSocket()`);
	}
	let base: WebSocketClass | undefined;
	try {
		// RivetKit resolves `ws` from its own files.
		const ws: unknown = createRequire(clientEntrypoint)("ws");
		if (typeof ws === "function") base = ws as WebSocketClass;
	} catch {}
	if (base === undefined) {
		console.warn(
			"[open-orange] RivetKit opens Durable Object WebSockets with the built-in WebSocket, which holds about 10 times more memory for each socket than `ws`: RivetKit cannot load `ws`",
		);
		base = globalThis.WebSocket as unknown as WebSocketClass;
	}
	const ActorWebSocket = class extends base {
		constructor(url: string | URL, protocols?: string | string[], ...rest: unknown[]) {
			const target = actorGatewayWebSocket(url, protocols);
			super(target.url, target.protocols, ...rest);
		}
	};
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
	let picked: unknown;
	try {
		Object.defineProperty(globalThis, "WebSocket", {
			configurable: true,
			value: ActorWebSocket,
			writable: true,
		});
		// The loader reads the global before its first await.
		picked = Reflect.apply(importWebSocket, undefined, []);
	} finally {
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, "WebSocket");
		else Object.defineProperty(globalThis, "WebSocket", descriptor);
	}
	actorWebSocketsReady = true;
	void Promise.resolve(picked).then((webSocket) => {
		// A WebSocket without the token reaches no actor: the gateway closes it with `auth.invalid_token`.
		if (webSocket !== ActorWebSocket) {
			console.error("[open-orange] RivetKit picked its WebSocket before OpenOrange, so Durable Object WebSockets carry no actor token");
		}
	}, () => {});
}

function loadRivetKitPackage(): RivetKitModule {
	assertPinnedRivetKitBuild();
	return loadRivetKitSpecifier("rivetkit");
}

// Rivet's gateway authenticates every call to an Orange actor with the caller's Rivet token
// and its grants, so Orange actors accept any caller that the gateway admits.
export function createRivetActorDefinition(
	input: RivetActorDefinitionInput,
): RivetActorDefinition {
	return loadRivetKitPackage().actor(input);
}

export function createRivetInternalActorDefinition<State = Record<string, unknown>>(
	input: RivetInternalActorDefinitionInput<State>,
): RivetInternalActorDefinition {
	return loadRivetKitPackage().actor(input);
}

// A raw SQLite provider for an internal actor. `migrate` runs on every actor start, so it must
// be idempotent.
export function createRivetRawDatabaseProvider(
	migrate: (database: RivetRawDatabase) => Promise<void>,
): RivetRawDatabaseProvider {
	assertPinnedRivetKitBuild();
	return loadRivetKitSpecifier<RivetKitDbModule>("rivetkit/db").db({ onMigrate: migrate });
}


export function createRivetRegistry(
	options: CreateRivetRegistryOptions,
): RivetRegistry {
	assertPinnedRivetKitBuild(options.installedBuild);
	const engineHost = options.engineHost.includes(":")
		? `[${options.engineHost}]`
		: options.engineHost;
	connectDirectlyToRivetEngine(options.endpoint ?? `http://${engineHost}:${options.enginePort}`);
	const registry = loadRivetKitSpecifier<RivetKitModule>("rivetkit").setup({
			...(options.endpoint === undefined
				? {
						engineHost: options.engineHost,
						enginePort: options.enginePort,
						startEngine: true,
						...tokenOption(),
					}
				: {
						endpoint: options.endpoint,
						startEngine: false,
						// The runtime took RIVET_TOKEN out of the environment, so RivetKit cannot read it.
						...(new URL(options.endpoint).password.length > 0 ? {} : tokenOption()),
					}),
			// RivetKit 3 reads the pool under `node` and silently drops the 2.x `envoy` key.
			...(options.poolName === undefined ? {} : { node: { poolName: options.poolName } }),
			...namespaceOption(options.endpoint, options.namespace),
			noWelcome: true,
			// Orange starts Services itself, as it starts the Engine (see services-process.ts).
			startServices: false,
			// `orange dev` stops in seconds. A runner on a cluster waits as long as Rivet gives its
			// actors to stop, which is RivetKit's default: the Engine's actor stop threshold.
			shutdown: {
				disableSignalHandlers: true,
				...(options.endpoint === undefined ? { gracePeriodMs: 5_000 } : {}),
			},
			// RivetKit's 64 KiB default caps an action request, such as a Queues sendBatch(). The
			// Engine takes at most 32 MiB in one message from a runner, so that is the cap.
			// https://github.com/rivet-dev/actors/blob/cf8679c670bc1e0e22252a6daf0523b9a1771ed6/engine/packages/pegboard-envoy/src/routes.rs#L186
			maxIncomingMessageSize: 32 * 1024 * 1024,
			// RivetKit's 1 MiB default caps an action's result, such as a Durable Object RPC call's
			// return value (see bindings/durable-objects/rpc/action.ts), so it gets the same cap.
			// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-rust/packages/rivetkit-core/src/registry/http.rs#L287-L297
			maxOutgoingMessageSize: 32 * 1024 * 1024,
			// "local" runs SQLite in this process and stores its pages in the Engine,
			// so the data survives a runner that restarts on an empty disk.
			sqlite: "local",
			use: options.use,
		});
	let services: ServicesProcess | undefined;
	return {
		prometheusMetrics: () => registry.routes.prometheusMetrics(),
		async shutdown(): Promise<void> {
			try {
				await registry.shutdown();
			} finally {
				await services?.stop();
			}
		},
		async startAndWait(): Promise<void> {
			if (options.endpoint !== undefined) {
				await registry.startAndWait();
				return;
			}
			const startedAt = Date.now();
			const endpoint = `http://${engineHost}:${options.enginePort}`;
			// Services boots while the registry starts.
			services =
				options.services === undefined
					? undefined
					: startServices({
							...options.services,
							endpoint,
							namespace: options.namespace,
							token: rivetToken() ?? "default",
						});
			try {
				await Promise.all([registry.startAndWait(), services?.ready]);
			} catch (error: unknown) {
				await services?.stop();
				throw error;
			}
			if (services !== undefined) {
				// Streams of a Services process that a crash or a kill ended stay routed to it until
				// the Engine's lost threshold passes, as Orange's own actors do.
				await sleepActorsOfExitedHosts({
					actorNames: [durableStreamActorName],
					endpoint,
					namespace: options.namespace,
					poolName: servicesPoolName,
					startedAt,
				});
			}
			await sleepActorsOfExitedHosts({
				actorNames: Object.keys(options.use),
				endpoint: `http://${engineHost}:${options.enginePort}`,
				namespace: options.namespace,
				// RivetKit resolves the envoy pool the same way when none is given.
				poolName: options.poolName ?? process.env.RIVET_POOL ?? "default",
				startedAt,
			});
		},
	};
}

const sleepCallConcurrency = 4;

interface SleepActorsOfExitedHostsOptions {
	actorNames: readonly string[];
	endpoint: string;
	namespace: string;
	poolName: string;
	startedAt: number;
}

// The local Engine outlives `orange dev`. When an earlier `orange dev` exited without a
// graceful shutdown, for example after SIGKILL, the Engine keeps routing its running actors
// to that dead envoy until the envoy lost threshold passes. Requests in that window fail
// after the gateway's retry budget. A sleeping actor is not routed to an envoy, so its next
// request waits for the Engine to restart it on this process's envoy instead.
// Only actors of this process's envoy pool are swept. In a multi-Worker session, actors
// with the same name in another Worker's pool run on that Worker's live envoy.
export async function sleepActorsOfExitedHosts(
	options: SleepActorsOfExitedHostsOptions,
): Promise<void> {
	// RivetKit authenticates to a local Engine with RIVET_TOKEN or the token `default`.
	const authorization = `Bearer ${rivetToken() ?? "default"}`;
	const staleActorIds: string[] = [];
	for (const name of options.actorNames) {
		let cursor: string | undefined;
		do {
			const url = new URL("/actors", options.endpoint);
			url.searchParams.set("namespace", options.namespace);
			url.searchParams.set("name", name);
			if (cursor !== undefined) url.searchParams.set("cursor", cursor);
			const page = parseEngineActorPage(
				await requestEngineApi(url, { headers: { authorization } }),
			);
			for (const actor of page.actors) {
				// Actors that this process's envoy started became connectable after startup.
				if (
					actor.pool === options.poolName &&
					actor.connectableTs !== null &&
					actor.connectableTs < options.startedAt
				) {
					staleActorIds.push(actor.actorId);
				}
			}
			cursor = page.actors.length > 0 ? page.cursor : undefined;
		} while (cursor !== undefined);
	}
	// A restart can find thousands of stale actors. A few workers send the sleep calls, so the
	// Engine does not get one connection per actor. After a failure, no new call starts, and the
	// calls already sent finish before the failure propagates.
	let nextActor = 0;
	let failed = false;
	let failure: unknown;
	await Promise.all(
		Array.from({ length: Math.min(sleepCallConcurrency, staleActorIds.length) }, async () => {
			while (!failed && nextActor < staleActorIds.length) {
				const actorId = staleActorIds[nextActor++]!;
				try {
					const url = new URL(
						`/actors/${encodeURIComponent(actorId)}/sleep`,
						options.endpoint,
					);
					url.searchParams.set("namespace", options.namespace);
					await requestEngineApi(url, {
						body: "{}",
						headers: { authorization, "content-type": "application/json" },
						method: "POST",
					});
				} catch (error) {
					if (!failed) failure = error;
					failed = true;
				}
			}
		}),
	);
	if (failed) throw failure;
}

interface EngineActor {
	actorId: string;
	connectableTs: number | null;
	pool: string;
}

interface EngineActorPage {
	actors: EngineActor[];
	cursor: string | undefined;
}

function parseEngineActorPage(page: unknown): EngineActorPage {
	const actors = isRecord(page) ? page.actors : undefined;
	const pagination = isRecord(page) ? page.pagination : undefined;
	if (!Array.isArray(actors) || !isRecord(pagination)) {
		throw new Error("The Rivet Engine returned an invalid actor list");
	}
	return {
		actors: actors.map(parseEngineActor),
		cursor: typeof pagination.cursor === "string" ? pagination.cursor : undefined,
	};
}

function parseEngineActor(actor: unknown): EngineActor {
	if (
		!isRecord(actor) ||
		typeof actor.actor_id !== "string" ||
		typeof actor.pool !== "string" ||
		(actor.connectable_ts !== null && typeof actor.connectable_ts !== "number")
	) {
		throw new Error("The Rivet Engine returned an invalid actor");
	}
	return {
		actorId: actor.actor_id,
		connectableTs: actor.connectable_ts,
		pool: actor.pool,
	};
}

// The Engine's depot answers `unavailable` or `overloaded` while it cannot open a volume yet, and
// opens it again after a backoff of up to 5 s. Both callers read or put an actor to sleep, so they
// can send the same request again.
// https://github.com/rivet-dev/rivet/blob/e5ed3911ebff8ddc35c08b3f6c6eb3f795d042f9/engine/packages/depot-worker/src/command/volume_host.rs#L400-L407
// https://github.com/rivet-dev/rivet/blob/e5ed3911ebff8ddc35c08b3f6c6eb3f795d042f9/engine/packages/depot-worker/src/command/volume_host.rs#L474-L494
const engineStorageRetryMs = 20_000;

async function requestEngineApi(url: URL, init: RequestInit): Promise<unknown> {
	const deadline = Date.now() + engineStorageRetryMs;
	for (let attempt = 0; ; attempt++) {
		const response = await undiciFetch(url, init);
		if (response.ok) return response.json();
		const text = await response.text();
		if (!isTransientEngineStorageError(text) || Date.now() > deadline) {
			throw new Error(
				`Rivet Engine request ${init.method ?? "GET"} ${url.pathname} failed with status ${response.status}: ${text}`,
			);
		}
		await delay(Math.min(100 * 2 ** attempt, 2_000));
	}
}

function isTransientEngineStorageError(body: string): boolean {
	try {
		const error: unknown = JSON.parse(body);
		return isRecord(error) && error.group === "depot" && (error.code === "unavailable" || error.code === "overloaded");
	} catch {
		return false;
	}
}

// Enough actor IDs for every object a busy node calls, so a stub made for each request costs no lookup.
const maxCachedActorIds = 10_000;
// A key handle in RivetKit sends a call again, after 100 ms, when Rivet answers one of these: the
// call reached no running actor, so nothing ran it. Orange calls actors by ID with RivetKit handles
// that do not, so Orange keeps the same policy. When the actor is gone, the key is resolved again.
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit/src/client/actor-handle.ts#L551-L586
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit/src/client/errors.ts#L42-L47
const transientActorCodes = new Set(["starting", "stopping", "not_configured", "dropped_reply"]);
const goneActorCodes = new Set(["not_found", "destroying"]);
const schedulingCodes = new Set(["actor_ready_timeout", "actor_runner_failed"]);
const lifecycleRetryDelayMs = 100;
// The lifecycle rejections that only come before the actor took the call, so a call that must run
// once can be sent again on them: the gateway found no actor, or RivetKit refused the call while its
// actor was starting or destroying. RivetKit also answers `actor.stopping` and
// `actor.dropped_reply` after the method ran, so those are not here.
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/engine/packages/pegboard-gateway/src/acquire.rs#L405-L420
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-rust/packages/rivetkit-core/src/registry/mod.rs#L1142-L1186
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-rust/packages/rivetkit-core/src/actor/task.rs#L1246-L1267
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit-napi/src/napi_actor_events.rs#L892-L911
const beforeDispatchActorCodes = new Set(["not_found", "starting", "destroying"]);

/** Which lifecycle rejections send a call again: all of them, only those before dispatch, or none. */
type LifecycleResend = "any" | "beforeDispatch" | "never";

type RivetErrorCode = { group: string; code: string };

function rivetErrorOf(error: unknown): RivetErrorCode | undefined {
	if (!(error instanceof Error)) return undefined;
	const group: unknown = Reflect.get(error, "group");
	const code: unknown = Reflect.get(error, "code");
	return typeof group === "string" && typeof code === "string" ? { group, code } : undefined;
}

// The Rivet error of a call's response: in `x-rivet-error`, or in a JSON error body.
async function rivetErrorOfResponse(response: Response): Promise<RivetErrorCode | undefined> {
	if (response.ok) return undefined;
	const header = response.headers.get("x-rivet-error");
	if (header !== null) {
		const separator = header.indexOf(".");
		return separator < 0 ? undefined : { group: header.slice(0, separator), code: header.slice(separator + 1) };
	}
	if (!response.headers.get("content-type")?.includes("application/json")) return undefined;
	try {
		const body: unknown = await response.clone().json();
		return isRecord(body) && typeof body.group === "string" && typeof body.code === "string"
			? { group: body.group, code: body.code }
			: undefined;
	} catch {
		return undefined;
	}
}

/** `gone` when the actor no longer exists, `retry` when it was not running, else undefined. */
function lifecycleRejection(error: RivetErrorCode | undefined): "gone" | "retry" | undefined {
	if (error === undefined) return undefined;
	if (error.group === "actor") {
		if (goneActorCodes.has(error.code) || error.code.startsWith("destroyed_")) return "gone";
		if (transientActorCodes.has(error.code)) return "retry";
	}
	if (error.group === "guard" && schedulingCodes.has(error.code)) return "retry";
	return undefined;
}

// The Engine answers `create_pending` when it stopped waiting for an actor it is still creating, and
// asks the caller to look the actor up rather than create it again.
const createPendingCode = "create_pending";
const createPendingWaitMs = 30_000;

// Looks the actor up by key until the Engine has created it.
async function waitForCreatedActor(
	control: RivetKitClient,
	actorName: string,
	key: readonly string[],
	pending: unknown,
): Promise<string> {
	const deadline = Date.now() + createPendingWaitMs;
	for (;;) {
		await delay(250);
		try {
			return await control.get(actorName, [...key]).resolve();
		} catch (error: unknown) {
			if (!isRivetActorNotFound(error)) throw error;
			if (Date.now() > deadline) throw pending;
		}
	}
}

/**
 * Returns signals that abort with their call's own signal or with `disposed`, whichever aborts
 * first, like `AbortSignal.any([signal, disposed])`. AbortSignal.any() would make `disposed` the
 * source of every call's signal, and Node cleans up each collected AbortSignal.any() signal by
 * walking all the signals that share its source, so every call would cost O(calls not yet
 * collected). Here each call's controller is tracked weakly and forgotten in O(1).
 */
function createDisposableCallSignals(
	disposed: AbortSignal,
): (signal: AbortSignal | null | undefined) => AbortSignal {
	const calls = new Set<WeakRef<AbortController>>();
	// A controller lives as long as its signal, which undici holds while the call can still abort.
	const controllers = new WeakMap<AbortSignal, AbortController>();
	const forget = new FinalizationRegistry<WeakRef<AbortController>>((call) => calls.delete(call));
	disposed.addEventListener(
		"abort",
		() => {
			for (const call of calls) call.deref()?.abort(disposed.reason);
			calls.clear();
		},
		{ once: true },
	);
	return (signal) => {
		if (signal == null) return disposed;
		if (signal.aborted || disposed.aborted) return signal.aborted ? signal : disposed;
		const controller = new AbortController();
		signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
		controllers.set(controller.signal, controller);
		const call = new WeakRef(controller);
		calls.add(call);
		forget.register(controller, call);
		return controller.signal;
	};
}

/**
 * The answer of a gateway action, read whole. RivetKit reads an action's answer through `ok`,
 * `status`, `statusText`, `headers.get()` and `arrayBuffer()` only, so an action needs none of
 * the Request, Response, body streams and body clone that fetch() makes for each call.
 * https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit/src/client/utils.ts#L150-L290
 */
class GatewayActionResponse {
	readonly body = null;
	readonly ok: boolean;
	readonly statusText: string;
	#headers: UndiciHeaders | undefined;

	constructor(
		readonly status: number,
		readonly rawHeaders: IncomingHttpHeaders,
		readonly bytes: Uint8Array,
	) {
		this.ok = status >= 200 && status < 300;
		this.statusText = STATUS_CODES[status] ?? "";
	}

	get headers(): UndiciHeaders {
		if (this.#headers === undefined) {
			this.#headers = new UndiciHeaders();
			for (const [name, value] of Object.entries(this.rawHeaders)) {
				for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
					this.#headers.append(name, item);
				}
			}
		}
		return this.#headers;
	}

	async arrayBuffer(): Promise<ArrayBuffer> {
		return this.bytes.slice().buffer;
	}

	async text(): Promise<string> {
		return new TextDecoder().decode(this.bytes);
	}
}

/**
 * Sends one action to the Engine gateway with the Engine dispatcher's request(). A failure rejects
 * as fetch() rejects: with the signal's reason when the signal aborted, and otherwise with
 * `TypeError: fetch failed` whose cause is the network error. Rivet's gateway answers actions
 * itself and never redirects them, so nothing follows a redirect.
 */
async function sendGatewayAction(
	url: URL,
	token: string,
	init: Parameters<typeof globalThis.fetch>[1],
	signal: AbortSignal | undefined,
): Promise<GatewayActionResponse> {
	const headers: Record<string, string> = {};
	const names = new UndiciHeaders(init?.headers as ConstructorParameters<typeof UndiciHeaders>[0]);
	for (const [name, value] of names) headers[name] = value;
	headers["x-rivet-token"] = token;
	const body = init?.body;
	try {
		signal?.throwIfAborted();
		const response = await workerFetchDispatcher().request({
			body:
				body === undefined || body === null
					? null
					: body instanceof ArrayBuffer
						? new Uint8Array(body)
						: (body as Uint8Array),
			headers,
			method: (init?.method ?? "GET") as "GET",
			origin: url.origin,
			path: `${url.pathname}${url.search}`,
			signal,
		});
		return new GatewayActionResponse(
			response.statusCode,
			response.headers,
			new Uint8Array(await response.body.arrayBuffer()),
		);
	} catch (error: unknown) {
		if (signal?.aborted === true) throw signal.reason;
		throw new TypeError("fetch failed", { cause: error });
	}
}

/**
 * Sends one action whose argument is bytes straight to the Engine gateway, as RivetKit's client
 * sends it (see gateway-action.ts), with the Engine dispatcher that the Worker's fetch() uses. A
 * failure rejects as sendGatewayAction()'s does.
 */
async function sendBytesAction(
	gateway: { readonly origin: string; readonly pathPrefix: string; readonly query: string },
	actorId: string,
	name: string,
	bytes: Uint8Array,
	token: string,
	signal: AbortSignal | undefined,
): Promise<unknown> {
	let status: number;
	let contentType: string | undefined;
	let body: Uint8Array;
	const ended = startOutboundWork("fetch");
	try {
		signal?.throwIfAborted();
		const response = await workerFetchDispatcher().request({
			body: encodeGatewayActionRequest(bytes),
			headers: {
				"content-type": "application/octet-stream",
				"user-agent": rivetKitUserAgent(),
				"x-rivet-encoding": "bare",
				"x-rivet-token": token,
			},
			method: "POST",
			origin: gateway.origin,
			path: `${gateway.pathPrefix}/gateway/${encodeURIComponent(actorId)}/action/${encodeURIComponent(name)}?${gateway.query}`,
			signal,
		});
		status = response.statusCode;
		const type = response.headers["content-type"];
		contentType = Array.isArray(type) ? type.join(", ") : type;
		body = new Uint8Array(await response.body.arrayBuffer());
	} catch (error: unknown) {
		if (signal?.aborted === true) throw signal.reason;
		throw new TypeError("fetch failed", { cause: error });
	} finally {
		ended?.();
	}
	if (status >= 200 && status < 300) return decodeGatewayActionResponse(body);
	throw decodeGatewayActionError(status, STATUS_CODES[status] ?? "", contentType, body);
}

let userAgent: string | undefined;
// The User-Agent that RivetKit's client sends.
function rivetKitUserAgent(): string {
	userAgent ??= loadRivetKitSpecifier<{ httpUserAgent(): string }>("rivetkit/utils").httpUserAgent();
	return userAgent;
}

// RivetKit sends an action as `POST /gateway/<actor ID>/action/<name>`.
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit/src/client/actor-handle.ts#L410-L413
const gatewayActionPathPattern = /^\/gateway\/[^/]+\/action\//;

function isGatewayActionPath(pathname: string): boolean {
	return gatewayActionPathPattern.test(pathname);
}

export function createRivetActorClient(
	options: CreateRivetActorClientOptions,
): RivetActorClient {
	assertPinnedRivetKitBuild();
	// Gateway calls that are in flight when the client is disposed, or that Worker code starts
	// afterwards, fail at once. The local Engine waits for every open gateway call before it exits,
	// so one call that never ends would hold `orange dev` until the Engine's forced shutdown.
	const disposed = new AbortController();
	const gatewayCallSignal = createDisposableCallSignals(disposed.signal);
	// A bad token lifetime fails at startup, not at the first call.
	actorTokenDurationSeconds();
	connectDirectlyToRivetEngine(options.endpoint);
	useTokenWebSocketsForActors();
	const { createClient } = loadRivetKitSpecifier<RivetKitClientModule>("rivetkit/client");
	// The control client holds the node's Rivet token. It resolves keys to actor IDs, creates and
	// forks actors, and mints the tokens for the gateway client. It never calls the gateway.
	const control = createClient({
		devtools: false,
		disableMetadataLookup: true,
		encoding: "bare",
		endpoint: options.endpoint,
		fetch: () => {
			throw new Error("OpenOrange's Rivet control client never calls the gateway");
		},
		...namespaceOption(options.endpoint, options.namespace),
		...(new URL(options.endpoint).password.length > 0 ? {} : controlTokenOption()),
		...(options.poolName === undefined ? {} : { poolName: options.poolName }),
	});
	const mintToken = async (actorId: string, durationSeconds: number): Promise<IssuedActorToken> =>
		await control.auth.issueToken({
			expiresIn: durationSeconds,
			grants: [{ operations: ["read"], resource: "actor_gateway", target: { id: actorId } }],
		});
	const endpoint = new URL(options.endpoint);
	const namespace = endpoint.username.length > 0 ? decodeURIComponent(endpoint.username) : options.namespace;
	endpoint.username = "";
	endpoint.password = "";
	// The gateway client calls actors by ID only. Each HTTP call carries the token for its actor in
	// `x-rivet-token`, and each WebSocket carries it as a subprotocol (see useTokenWebSocketsForActors()).
	// Both replace any other credential, such as RivetKit's local default token in the path.
	const createGatewayClient = (extra: Record<string, unknown>): RivetKitClient => createClient({
		...extra,
		devtools: false,
		disableMetadataLookup: true,
		encoding: "bare",
		endpoint: endpoint.href,
		fetch: async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
			const request = actorGatewayRequest(input instanceof Request ? input.url : input);
			if (request === undefined) {
				throw new Error("OpenOrange's Rivet gateway client called outside the gateway");
			}
			const token = await actorGatewayToken(request.actorId, mintToken);
			const signal = gatewayCallSignal(init?.signal);
			if (isGatewayActionPath(request.url.pathname)) {
				// RivetKit reads an action's answer itself and never hands its Response to Worker
				// code, so the action skips the Worker's fetch() and its Request and Response
				// wrappers. The stub already waited for the output gate (see ordering.ts), and the
				// Engine dispatcher is the one the Worker's fetch() uses.
				const ended = startOutboundWork("fetch");
				try {
					return (await sendGatewayAction(request.url, token, init, signal)) as unknown as Response;
				} finally {
					ended?.();
				}
			}
			const headers = new Headers(init?.headers);
			headers.set("x-rivet-token", token);
			return await globalThis.fetch(request.url, { ...init, headers, signal });
		},
		namespace,
		...(options.poolName === undefined ? {} : { poolName: options.poolName }),
	});
	const gateway = createGatewayClient({});
	// Where an action that is sent once goes. RivetKit's client resends an action on lifecycle and
	// gateway errors, such as `guard.tunnel_message_timeout`, after which the action may already
	// have run, so such an action is sent by sendBytesAction(), which never resends it.
	// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit/src/client/lifecycle-errors.ts#L323-L369
	const directGateway = {
		origin: endpoint.origin,
		pathPrefix: endpoint.pathname.replace(/\/$/, ""),
		query: new URLSearchParams({ "rvt-namespace": namespace }).toString(),
	};
	const sendActionOnce = async (
		actorId: string,
		options: { args: unknown[]; name: string; signal?: AbortSignal },
	): Promise<unknown> => {
		const [bytes] = options.args;
		if (options.args.length !== 1 || !(bytes instanceof Uint8Array)) {
			throw new TypeError("OpenOrange sends an action once only with one Uint8Array argument");
		}
		const token = await actorGatewayToken(actorId, mintToken);
		return await sendBytesAction(directGateway, actorId, options.name, bytes, token, gatewayCallSignal(options.signal));
	};
	// Actor IDs by actor name and key, most recently used last.
	const actorIds = new Map<string, { actorId: Promise<string>; resolved?: string }>();
	const rememberActorId = (cacheKey: string, actorId: Promise<string>): Promise<string> => {
		const entry: { actorId: Promise<string>; resolved?: string } = { actorId };
		actorIds.delete(cacheKey);
		actorIds.set(cacheKey, entry);
		if (actorIds.size > maxCachedActorIds) actorIds.delete(actorIds.keys().next().value!);
		actorId.then(
			(resolved) => {
				entry.resolved = resolved;
			},
			// A failed lookup is not kept, so the next call looks the key up again.
			() => {
				if (actorIds.get(cacheKey) === entry) actorIds.delete(cacheKey);
			},
		);
		return actorId;
	};
	const resolveActorId = (cacheKey: string, resolve: () => Promise<string>): Promise<string> => {
		const entry = actorIds.get(cacheKey);
		if (entry === undefined) return rememberActorId(cacheKey, resolve());
		actorIds.delete(cacheKey);
		actorIds.set(cacheKey, entry);
		return entry.actorId;
	};
	const forgetActorId = (cacheKey: string, actorId: string): void => {
		if (actorIds.get(cacheKey)?.resolved === actorId) actorIds.delete(cacheKey);
	};
	// A handle that resolves its key to an actor ID once for every client, and calls the actor by ID.
	// `attempts` is how many times a call goes out while its actor is not running: as many as a
	// RivetKit key handle sends, and 1 for an actor that was created by ID.
	// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit/src/client/actor-handle.ts#L555-L561
	const actorHandle = (
		actorName: string,
		key: readonly string[],
		resolve: () => Promise<string>,
		attempts: number,
	): RivetActorHandle => {
		const cacheKey = JSON.stringify([actorName, key]);
		const call = async <Result>(
			send: (actorId: string) => Promise<Result>,
			rejectionOf: (result: Result) => Promise<RivetErrorCode | undefined>,
			resend: LifecycleResend = "any",
		): Promise<Result> => {
			const resends = (code: RivetErrorCode | undefined): boolean =>
				resend === "any" ||
				(resend === "beforeDispatch" && code?.group === "actor" && beforeDispatchActorCodes.has(code.code));
			for (let attempt = 1; ; attempt++) {
				const actorId = await resolveActorId(cacheKey, resolve);
				await actorGatewayToken(actorId, mintToken);
				let result: Result;
				try {
					result = await send(actorId);
				} catch (error: unknown) {
					const code = rivetErrorOf(error);
					const rejection = lifecycleRejection(code);
					if (rejection === "gone") forgetActorId(cacheKey, actorId);
					if (rejection === undefined || attempt >= attempts || !resends(code)) throw error;
					await delay(lifecycleRetryDelayMs);
					continue;
				}
				const code = await rejectionOf(result);
				const rejection = lifecycleRejection(code);
				if (rejection === "gone") forgetActorId(cacheKey, actorId);
				if (rejection === undefined || attempt >= attempts || !resends(code)) return result;
				if (result instanceof Response) await result.body?.cancel();
				await delay(lifecycleRetryDelayMs);
			}
		};
		const neverRejected = async (): Promise<undefined> => undefined;
		return {
			action: ({ sendOnce, ...options }) =>
				sendOnce === true
					? call((actorId) => sendActionOnce(actorId, options), neverRejected, "beforeDispatch")
					: call((actorId) => gateway.getForId(actorName, actorId).action(options), neverRejected),
			// Each attempt sends a copy of the body, so a later attempt can send it again, as a
			// RivetKit key handle does.
			// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit/src/client/actor-handle.ts#L788-L790
			fetch: (request, fetchOptions) =>
				call(
					(actorId) => gateway.getForId(actorName, actorId).fetch(request.body === null ? request : request.clone()),
					rivetErrorOfResponse,
					fetchOptions?.sendOnce === true ? "never" : "any",
				),
			webSocket: (path) => call((actorId) => gateway.getForId(actorName, actorId).webSocket(path), neverRejected),
		};
	};
	return {
		create: async (actorName, key, input) => {
			const actorId = await (
				await control.create(actorName, [...key], ...(input === undefined ? [] : [{ input }]))
			).resolve();
			rememberActorId(JSON.stringify([actorName, key]), Promise.resolve(actorId));
			return actorHandle(actorName, key, async () => actorId, 1);
		},
		dispose: async () => {
			disposed.abort(new Error("The OpenOrange runtime stopped"));
			await Promise.all([control.dispose(), gateway.dispose()]);
		},
		exists: async (actorName, key) => {
			try {
				await control.get(actorName, [...key]).resolve();
				return true;
			} catch (error: unknown) {
				if (isRivetActorNotFound(error)) return false;
				throw error;
			}
		},
		fork: async (actorName, sourceActorId, key, input) =>
			await (await control.fork(actorName, sourceActorId, { input, key: [...key] })).resolve(),
		get: (actorName, key) =>
			actorHandle(actorName, key, async () => await control.get(actorName, [...key]).resolve(), 24),
		resolve: async (actorName, key) => await control.get(actorName, [...key]).resolve(),
		getOrCreate: (actorName, key, createWithInput) =>
			actorHandle(
				actorName,
				key,
				async () => {
					try {
						return await control
							.getOrCreate(
								actorName,
								[...key],
								...(createWithInput === undefined ? [] : [{ createWithInput }]),
							)
							.resolve();
					} catch (error: unknown) {
						if (rivetErrorOf(error)?.code !== createPendingCode) throw error;
						return await waitForCreatedActor(control, actorName, key, error);
					}
				},
				60,
			),
	};
}

// RivetKit's client rejects a call through `get()` with this error when no
// actor has the key.
export function isRivetActorNotFound(error: unknown): boolean {
	return rivetActorErrorCode(error) === "not_found";
}

/** Whether the Engine's storage refused a request for now, such as during a volume transition. */
export function isRivetStorageOverloaded(error: unknown): boolean {
	return (
		error instanceof Error &&
		Reflect.get(error, "group") === "depot" &&
		Reflect.get(error, "code") === "overloaded"
	);
}

/** The code of a RivetKit `actor.*` error, such as `duplicate_key` or `fork_too_deep`. */
export function rivetActorErrorCode(error: unknown): string | undefined {
	if (!(error instanceof Error) || Reflect.get(error, "group") !== "actor") return undefined;
	const code: unknown = Reflect.get(error, "code");
	return typeof code === "string" ? code : undefined;
}
