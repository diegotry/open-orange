import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { copyProject, repositoryRoot, startOrangeDev, stopProjectEngines, type TemporaryProject, waitFor, withDeadline } from "../harness/orange-dev.js";

const fixture = join(repositoryRoot, "tests", "fixtures", "migrate-deno");

function migrateDeno(args: readonly string[]): Promise<{ code: number | null; output: string }> {
	const child = spawn(process.execPath, ["--import", "tsx", join(repositoryRoot, "src", "bin.ts"), "migrate", "deno", ...args], {
		cwd: repositoryRoot,
		env: { ...process.env, CI: "1", NO_COLOR: "1" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
	child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
	return withDeadline(new Promise((done) => child.once("exit", (code) => done({ code, output }))), `orange migrate deno ${args.join(" ")}`, 60_000);
}

// `orange migrate deno <dir>` writes to `<dir>-worker`, which dispose() deletes with the copy.
async function migratedProject(): Promise<{ app: TemporaryProject; out: string }> {
	const app = await copyProject(fixture);
	const out = `${app.directory}-worker`;
	const migrated = await migrateDeno([app.directory]);
	assert.equal(migrated.code, 0, migrated.output);
	// The symlink below and the test's own /__scheduled calls would hide a missing dependency or cron.
	assert.deepEqual(JSON.parse(await readFile(join(out, "package.json"), "utf8")).dependencies, { mime: "^4.0.0" });
	const wrangler = JSON.parse((await readFile(join(out, "wrangler.jsonc"), "utf8")).replace(/^\/\/.*\n/, "")) as { triggers?: { crons?: string[] } };
	assert.deepEqual(wrangler.triggers?.crons, ["*/5 * * * *", "0 9 * * 2"]);
	// Stands in for `pnpm install`, which would need the registry. mime is the app's one npm: import.
	await mkdir(join(out, "node_modules"), { recursive: true });
	await symlink(join(repositoryRoot, "node_modules", "mime"), join(out, "node_modules", "mime"));
	return { app, out };
}

async function lineOf(file: string, text: string): Promise<number> {
	const lines = (await readFile(join(fixture, file), "utf8")).split("\n");
	return lines.findIndex((line) => line.includes(text)) + 1;
}

test("a migrated Deno Deploy app answers on orange dev as on Deno, runs its cron jobs, and keeps its KV data across a restart", { timeout: 300_000 }, async () => {
	const { app, out } = await migratedProject();
	try {
		await writeFile(join(out, ".dev.vars"), "GREETING=hi\n");
		let dev = await startOrangeDev(out, "wrangler.jsonc", { args: ["--test-scheduled"] });
		try {
			// Read at module scope with Deno.env.get().
			assert.deepEqual(await dev.json("/"), { greeting: "hi", remote: "string" });
			assert.equal(await (await fetch(`${dev.origin}/type/app.css`)).text(), "text/css");
			assert.equal((await fetch(`${dev.origin}/missing`)).status, 404);

			// Concurrent adds all read the same last id at first, so all but one fail their check and retry.
			const added = await Promise.all(
				Array.from({ length: 8 }, async (_, index) => {
					const response = await fetch(`${dev.origin}/notes`, { body: `note ${index}`, method: "POST" });
					assert.equal(response.status, 201);
					return (await response.json()) as { id: number; text: string; versionstamp: string };
				}),
			);
			assert.deepEqual(added.map((note) => note.id).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);
			assert.equal(new Set(added.map((note) => note.versionstamp)).size, 8);
			const newest = added.toSorted((a, b) => b.id - a.id).slice(0, 3).map(({ id, text }) => ({ id, text }));
			assert.deepEqual(await dev.json("/notes?limit=3"), newest);

			await Promise.all(Array.from({ length: 5 }, () => fetch(`${dev.origin}/visits`, { method: "POST" })));
			assert.deepEqual(await dev.json("/visits"), { isU64: true, visits: 5 });

			// The Monday job of Deno's "0 9 * * 1" runs on Cloudflare's Monday, 2.
			assert.deepEqual(await dev.json("/jobs"), { cronRuns: 0, digest: false });
			assert.equal((await fetch(`${dev.origin}/__scheduled?cron=${encodeURIComponent("*/5 * * * *")}`)).status, 200);
			assert.equal((await fetch(`${dev.origin}/__scheduled?cron=${encodeURIComponent("0 9 * * 2")}`)).status, 200);
			assert.deepEqual(await dev.json("/jobs"), { cronRuns: 1, digest: true });

			assert.equal((await fetch(`${dev.origin}/flash?ms=2000`, { body: "soon gone", method: "POST" })).status, 204);
			assert.equal(await dev.json("/flash"), "soon gone");
			await waitFor("the expired flash entry to read as null", async () => (await dev.json("/flash")) === null, 15_000);
		} finally {
			await dev.close();
		}

		dev = await startOrangeDev(out, "wrangler.jsonc");
		try {
			assert.equal(((await dev.json("/notes?limit=20")) as unknown[]).length, 8);
			assert.deepEqual(await dev.json("/visits"), { isU64: true, visits: 5 });
		} finally {
			await dev.close();
		}
	} finally {
		await stopProjectEngines(out);
		await app.dispose();
	}
});

test("the report lists each Deno API that did not move with its file and line, and a dry run writes nothing", { timeout: 120_000 }, async () => {
	const app = await copyProject(fixture);
	try {
		const result = await migrateDeno([app.directory, "--dry-run", "--json"]);
		assert.equal(result.code, 0, result.output);
		const report = JSON.parse(result.output) as { items: { api: string; file: string; line: number; status: string }[] };
		const manual = report.items.filter((item) => item.status === "manual").map((item) => `${item.file}:${item.line} ${item.api}`);
		assert.deepEqual(manual, [
			`main.ts:${await lineOf("main.ts", "kv.listenQueue")} kv.listenQueue`,
			`main.ts:${await lineOf("main.ts", "Deno.readTextFile")} Deno.readTextFile`,
			"deno.json:1 tasks",
		]);
		await assert.rejects(stat(`${app.directory}-worker`), { code: "ENOENT" });
	} finally {
		await app.dispose();
	}
});

test("running it again rewrites its own output unless you changed it, and it writes nothing into a directory it did not write or for an app it cannot parse", { timeout: 120_000 }, async () => {
	const app = await copyProject(fixture);
	const out = `${app.directory}-worker`;
	try {
		assert.equal((await migrateDeno([app.directory])).code, 0);
		const main = join(app.directory, "main.ts");
		await writeFile(main, (await readFile(main, "utf8")).replace('?? "hello"', '?? "hey"'));
		const again = await migrateDeno([app.directory]);
		assert.equal(again.code, 0, again.output);
		assert.match(await readFile(join(out, "main.ts"), "utf8"), /\?\? "hey"/);

		await writeFile(join(out, "main.ts"), "// fixed by hand\n");
		const changed = await migrateDeno([app.directory]);
		assert.equal(changed.code, 1, changed.output);
		assert.match(changed.output, /changed since orange migrate deno wrote them[\s\S]*main\.ts[\s\S]*--force/);
		assert.equal(await readFile(join(out, "main.ts"), "utf8"), "// fixed by hand\n");
		assert.equal((await migrateDeno([app.directory, "--force"])).code, 0);
		assert.match(await readFile(join(out, "main.ts"), "utf8"), /\?\? "hey"/);

		const foreign = join(app.directory, "..", "foreign");
		await mkdir(foreign);
		await writeFile(join(foreign, "keep.txt"), "mine");
		const refused = await migrateDeno([app.directory, "--out", foreign]);
		assert.equal(refused.code, 1, refused.output);
		assert.match(refused.output, /did not write, so it wrote nothing/);
		await assert.rejects(stat(join(foreign, "wrangler.jsonc")), { code: "ENOENT" });

		await writeFile(join(app.directory, "lib", "broken.ts"), "export const x = ;\n");
		const unparsed = await migrateDeno([app.directory, "--out", join(app.directory, "..", "fresh")]);
		assert.equal(unparsed.code, 1, unparsed.output);
		assert.match(unparsed.output, /Couldn't parse lib\/broken\.ts:1:\d+/);
		await assert.rejects(stat(join(app.directory, "..", "fresh")), { code: "ENOENT" });

		assert.equal((await migrateDeno([app.directory, "--bogus"])).code, 2);
	} finally {
		await rm(out, { force: true, recursive: true });
		await app.dispose();
	}
});
