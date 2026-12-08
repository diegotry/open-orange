import assert from "node:assert/strict";
import test from "node:test";

import {
	createRivetActorClient,
	type RivetSqliteDatabase,
	type RivetSqliteExecuteResult,
	retryingSqliteDatabase,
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
