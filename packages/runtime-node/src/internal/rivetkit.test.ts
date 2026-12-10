import assert from "node:assert/strict";
import test from "node:test";

import {
	createRivetActorClient,
	type RivetSqliteDatabase,
	type RivetSqliteExecuteResult,
	retryingSqliteDatabase,
	type ResolutionRetry,
	ResolutionRetryBudget,
	retryResolution,
	untilAborted,
	SqliteBusyTimeoutError,
} from "./rivetkit.js";

test("creates stateless get-or-create handles with the pinned RivetKit client", async () => {
	const client = createRivetActorClient({
		endpoint: "http://127.0.0.1:1",
		namespace: "default",
	});
	const handle = client.getOrCreate("openorange_fixture", [
		"deployment",
		"Counter",
		"",
		"canonical-id",
	]);

	assert.equal(typeof handle, "object");
	await client.dispose();
});

function fakeSqliteDatabase(executeSync: () => RivetSqliteExecuteResult): RivetSqliteDatabase {
	const fail = (): never => {
		throw new Error("not used");
	};
	return {
		beginTransactionSync: fail,
		commitTicket: () => 0,
		execSync: fail,
		executeSync,
		whenDurable: async () => {},
	};
}

const writerBusy = (): Error => Object.assign(new Error("SQLite writer is busy."), { code: "writer_busy", group: "sqlite" });

test("a SQLite call that finds the writer busy returns its result once the writer is free", () => {
	let calls = 0;
	const database = retryingSqliteDatabase(
		fakeSqliteDatabase(() => {
			calls += 1;
			if (calls <= 2) throw writerBusy();
			return { changes: 0, columns: ["x"], rows: [[1]] };
		}),
		1_000,
	);
	assert.deepEqual(database.executeSync("SELECT 1").rows, [[1]]);
});

test("a SQLite writer busy past the limit fails with an error that names the setting", () => {
	const database = retryingSqliteDatabase(
		fakeSqliteDatabase(() => {
			throw writerBusy();
		}),
		30,
	);
	assert.throws(() => database.executeSync("SELECT 1"), (error: unknown) => {
		assert.ok(error instanceof SqliteBusyTimeoutError);
		assert.match(error.message, /stayed busy for 30 ms, the limit\. Set ORANGE_SQLITE_BUSY_TIMEOUT_MS to raise it\./);
		return true;
	});
});

function rivetError(group: string, code: string, metadata?: unknown): Error {
	return Object.assign(new Error(`${group}.${code}`), { code, group, metadata });
}

// A clock that only moves when the retry sleeps, so a test runs at once and sees every wait.
function testRetry(overrides: Partial<ResolutionRetry> = {}): ResolutionRetry & { waits: number[] } {
	let now = 0;
	const waits: number[] = [];
	return {
		deadlineMs: 30_000,
		baseDelayMs: 250,
		maxDelayMs: 4_000,
		internalErrorAttempts: 3,
		budget: new ResolutionRetryBudget(1_000, 1_000, 0),
		now: () => now,
		random: () => 0.5,
		sleep: async (ms) => {
			waits.push(ms);
			now += ms;
		},
		waits,
		...overrides,
	};
}

function answering(answers: (Error | string)[]): { resolve: () => Promise<string>; calls: () => number } {
	let calls = 0;
	return {
		resolve: async () => {
			calls += 1;
			const answer = answers.shift();
			if (answer instanceof Error) throw answer;
			return answer ?? "unexpected";
		},
		calls: () => calls,
	};
}

test("resolves a key again after each transient Engine refusal, with growing jittered waits", async () => {
	const retry = testRetry();
	const { resolve, calls } = answering([
		rivetError("core", "internal_error"),
		rivetError("depot", "overloaded"),
		rivetError("depot", "unavailable"),
		rivetError("depot", "request_deadline_exceeded"),
		"actor-id",
	]);
	assert.equal(await retryResolution(resolve, retry), "actor-id");
	assert.equal(calls(), 5);
	assert.deepEqual(retry.waits, [187.5, 375, 750, 1_500]);
});

test("reports other resolution errors at once", async () => {
	const { resolve, calls } = answering([rivetError("actor", "duplicate_key")]);
	await assert.rejects(retryResolution(resolve, testRetry()), /actor\.duplicate_key/);
	assert.equal(calls(), 1);
});

test("gives up on core.internal_error after a few attempts", async () => {
	const failures = Array.from({ length: 10 }, () => rivetError("core", "internal_error"));
	const { resolve, calls } = answering(failures);
	await assert.rejects(retryResolution(resolve, testRetry()), /core\.internal_error/);
	assert.equal(calls(), 3);
});

test("a retry hint longer than the deadline ends the retries instead of extending them", async () => {
	const retry = testRetry();
	const { resolve, calls } = answering([rivetError("depot", "overloaded", { retry_after_ms: 60_000 }), "late"]);
	await assert.rejects(retryResolution(resolve, retry), /depot\.overloaded/);
	assert.equal(calls(), 1);
	assert.deepEqual(retry.waits, []);
});

test("a zero retry hint still backs off", async () => {
	const retry = testRetry();
	const { resolve } = answering([rivetError("depot", "overloaded", { retry_after_ms: 0 }), "actor-id"]);
	assert.equal(await retryResolution(resolve, retry), "actor-id");
	assert.deepEqual(retry.waits, [187.5]);
});

test("an empty shared retry budget ends the retries", async () => {
	const retry = testRetry({ budget: new ResolutionRetryBudget(0, 1, 0) });
	const failures = Array.from({ length: 5 }, () => rivetError("depot", "overloaded"));
	const { resolve, calls } = answering(failures);
	await assert.rejects(retryResolution(resolve, retry), /depot\.overloaded/);
	assert.equal(calls(), 2);
});

test("an aborted call stops waiting for a shared resolution that another call still gets", async () => {
	let finish: (actorId: string) => void = () => {};
	const shared = new Promise<string>((resolve) => {
		finish = resolve;
	});
	const aborted = new AbortController();
	const waiting = untilAborted(shared, aborted.signal);
	const other = untilAborted(shared, new AbortController().signal);
	aborted.abort(new Error("caller went away"));
	await assert.rejects(waiting, /caller went away/);
	finish("actor-id");
	assert.equal(await other, "actor-id");
});
