import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { isRecord, startOrangeDev, stopProjectEngines, waitFor } from "../harness/orange-dev.js";

// Drives `orange d1` commands and `orange dev` as real processes against one
// project, so the database the commands write is the one the Worker reads.

const cliEntrypoint = fileURLToPath(new URL("../../src/bin.ts", import.meta.url));

const worker = `export default {
	async fetch(request, env) {
		const { results } = await env.DB.prepare("SELECT body FROM notes ORDER BY id").all();
		return Response.json(results.map((row) => row.body));
	},
};
`;

interface CommandResult {
	code: number | null;
	stderr: string;
	stdout: string;
}

function orangeIn(projectRoot: string, ...args: string[]): Promise<CommandResult> {
	return new Promise((resolveResult) => {
		const child = spawn(
			process.execPath,
			["--import", "tsx", cliEntrypoint, "--config", join(projectRoot, "wrangler.json"), ...args],
			{ env: { ...process.env, CI: "1", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] },
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: unknown) => {
			stdout += String(chunk);
		});
		child.stderr.on("data", (chunk: unknown) => {
			stderr += String(chunk);
		});
		child.once("exit", (code) => resolveResult({ code, stderr, stdout }));
	});
}

// The result rows of each statement that `orange d1 execute --json` ran.
async function queryIn(projectRoot: string, sql: string): Promise<unknown[]> {
	const result = await orangeIn(projectRoot, "d1", "execute", "app", "--local", "--json", "--command", sql);
	assert.equal(result.code, 0, result.stderr);
	const parsed: unknown = JSON.parse(result.stdout);
	assert.ok(Array.isArray(parsed));
	return parsed.map((entry: unknown) => (isRecord(entry) ? entry.results : undefined));
}

async function createProject(prefix: string, crons?: string[]): Promise<string> {
	const projectRoot = await mkdtemp(join(tmpdir(), prefix));
	await mkdir(join(projectRoot, "db", "migrations"), { recursive: true });
	await writeFile(
		join(projectRoot, "wrangler.json"),
		JSON.stringify({
			compatibility_date: "2026-09-03",
			d1_databases: [
				{
					binding: "DB",
					database_id: "app-db",
					database_name: "app",
					migrations_dir: "db/migrations",
					migrations_table: "schema_migrations",
				},
			],
			main: "./worker.js",
			name: "d1-e2e",
			...(crons === undefined ? {} : { triggers: { crons } }),
		}),
	);
	await writeFile(join(projectRoot, "worker.js"), worker);
	return projectRoot;
}

describe("orange d1 against the local database", () => {
	let projectRoot = "";
	const orange = (...args: string[]): Promise<CommandResult> => orangeIn(projectRoot, ...args);
	const query = (sql: string): Promise<unknown[]> => queryIn(projectRoot, sql);
	const writeMigration = (name: string, sql: string): Promise<void> =>
		writeFile(join(projectRoot, "db", "migrations", name), sql);

	before(async () => {
		projectRoot = await createProject("open-orange-d1-");
		await writeMigration(
			"0001_init.sql",
			"-- Notes table\nCREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);\n",
		);
		await writeMigration("0002_seed.sql", "INSERT INTO notes (body) VALUES ('first');\n");
		await writeMigration(
			"0003_broken.sql",
			"INSERT INTO notes (body) VALUES ('partial');\nINSERT INTO missing VALUES (1);\n",
		);
		await writeMigration("0004_last.sql", "INSERT INTO notes (body) VALUES ('last');\n");
	});

	after(async () => {
		await stopProjectEngines(projectRoot);
		await rm(projectRoot, { force: true, recursive: true });
	});

	it("rejects a database that the configuration does not define", async () => {
		const result = await orange("d1", "execute", "other", "--command", "SELECT 1");
		assert.equal(result.code, 1);
		assert.match(
			result.stderr,
			/Couldn't find a D1 DB with the name or binding 'other' in your wrangler.json file\./,
		);
	});

	it("applies migrations in order, rolls back a failed one, and orange dev reads the result", async () => {
		const pending = await orange("d1", "migrations", "list", "DB", "--local");
		assert.equal(pending.code, 0, pending.stderr);
		assert.deepEqual(pending.stdout.match(/\d{4}_\w+\.sql/g), [
			"0001_init.sql",
			"0002_seed.sql",
			"0003_broken.sql",
			"0004_last.sql",
		]);

		// The failed migration rolls back its own insert, and later ones do not run.
		const failed = await orange("d1", "migrations", "apply", "app", "--local");
		assert.equal(failed.code, 1);
		assert.match(
			failed.stderr,
			/Migration 0003_broken\.sql failed with the following errors:\nno such table: missing/,
		);
		assert.deepEqual(
			await query("SELECT body FROM notes ORDER BY id; SELECT name FROM schema_migrations ORDER BY id"),
			[[{ body: "first" }], [{ name: "0001_init.sql" }, { name: "0002_seed.sql" }]],
		);

		await writeMigration("0003_broken.sql", "INSERT INTO notes (body) VALUES ('fixed');\n");
		const applied = await orange("d1", "migrations", "apply", "DB", "--local");
		assert.equal(applied.code, 0, applied.stderr);
		const again = await orange("d1", "migrations", "apply", "DB", "--local");
		assert.equal(again.code, 0, again.stderr);
		assert.match(again.stdout, /No migrations to apply!/);

		const dev = await startOrangeDev(projectRoot, "wrangler.json");
		try {
			assert.deepEqual(await dev.json("/"), ["first", "fixed", "last"]);
		} finally {
			await dev.close();
		}
	});
});

// rivet-dev/open-orange#82: `CASE ... END` used to end a trigger early or merge the statements after it.
describe("orange d1 splits SQL into statements where SQLite does", () => {
	let projectRoot = "";

	before(async () => {
		projectRoot = await createProject("open-orange-d1-split-");
	});

	after(async () => {
		await stopProjectEngines(projectRoot);
		await rm(projectRoot, { force: true, recursive: true });
	});

	it("applies a trigger with a CASE expression, and returns every result set", async () => {
		const migrations = join(projectRoot, "db", "migrations");
		await writeFile(
			join(migrations, "0001_tables.sql"),
			"CREATE TABLE audit (id INTEGER PRIMARY KEY, val TEXT);\nCREATE TABLE items (id INTEGER PRIMARY KEY, status TEXT, rank INTEGER);\n",
		);
		await writeFile(
			join(migrations, "0002_trigger.sql"),
			`CREATE TRIGGER items_audit AFTER INSERT ON items
BEGIN
  INSERT INTO audit (val) VALUES ((CASE WHEN NEW.status = 'ok' THEN 'good' ELSE 'bad' END ));
END;
`,
		);
		const applied = await orangeIn(projectRoot, "d1", "migrations", "apply", "DB", "--local");
		assert.equal(applied.code, 0, applied.stderr);

		assert.deepEqual(
			await queryIn(
				projectRoot,
				"INSERT INTO items (status) VALUES ('ok'), ('no'); UPDATE items SET rank = CASE WHEN status = 'ok' THEN 1 ELSE 2 END, status = upper(status); SELECT val FROM audit ORDER BY id; SELECT CASE 1 WHEN 1 THEN 'a' END, 2 AS b; SELECT 99 AS second_stmt;",
			),
			[[], [], [{ val: "good" }, { val: "bad" }], [{ "CASE 1 WHEN 1 THEN 'a' END": "a", b: 2 }], [{ second_stmt: 99 }]],
		);
	});
});

// rivet-dev/open-orange#92: a D1 command shares the Worker's storage, and its
// runtime used to delete the Worker's cron jobs.
describe("orange d1 next to a Worker with crons", () => {
	let projectRoot = "";

	before(async () => {
		projectRoot = await createProject("open-orange-d1-cron-", ["* * * * *"]);
		await writeFile(
			join(projectRoot, "worker.js"),
			`export default {
	async scheduled(event, env) {
		await env.DB.prepare("INSERT INTO ticks (time) VALUES (?)").bind(event.scheduledTime).run();
	},
	async fetch(request, env) {
		const row = await env.DB.prepare("SELECT MAX(time) AS last FROM ticks").first();
		return Response.json(row.last);
	},
};
`,
		);
	});

	after(async () => {
		await stopProjectEngines(projectRoot);
		await rm(projectRoot, { force: true, recursive: true });
	});

	it("keeps the Worker's cron running after a D1 command", { timeout: 150_000 }, async () => {
		await queryIn(projectRoot, "CREATE TABLE ticks (time INTEGER NOT NULL)");
		const dev = await startOrangeDev(projectRoot, "wrangler.json");
		try {
			await waitFor("the cron's next run in the output", () => /"\* \* \* \* \*" next /.test(dev.output()), 10_000);
			await queryIn(projectRoot, "SELECT COUNT(*) FROM ticks");
			// The first tick that starts after the command ended.
			const nextTick = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
			await waitFor(
				"a cron tick after the D1 command",
				async () => {
					const last = await dev.json("/");
					return typeof last === "number" && last >= nextTick;
				},
				nextTick - Date.now() + 30_000,
			);
		} finally {
			await dev.close();
		}
	});
});
