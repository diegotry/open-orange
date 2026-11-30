import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { after, test } from "node:test";

import { ExpectedFailure } from "../cli/issue-report.js";
import { SUPPORTED_COMPATIBILITY_DATE } from "../config/profile.js";
import { runMigrateDeno } from "./migrate-deno.js";

const root = await mkdtemp(join(tmpdir(), "orange-migrate-deno-"));
after(() => rm(root, { force: true, recursive: true }));
let apps = 0;

interface Report {
	files: string[];
	items: { api: string; file: string; line: number; note: string; status: "manual" | "migrated" }[];
	out: string;
	removed: string[];
}

async function writeTree(directory: string, files: Record<string, string>): Promise<void> {
	for (const [path, text] of Object.entries(files)) {
		await mkdir(dirname(join(directory, path)), { recursive: true });
		await writeFile(join(directory, path), text);
	}
}

async function app(files: Record<string, string>): Promise<string> {
	apps += 1;
	const directory = join(root, `app-${apps}`);
	await writeTree(directory, files);
	return directory;
}

async function run(args: readonly string[]): Promise<string[]> {
	const lines: string[] = [];
	const io = { error: (line: string) => lines.push(line), log: (line: string) => lines.push(line) };
	assert.equal(await runMigrateDeno(args, io), 0, lines.join("\n"));
	return lines;
}

async function migrate(source: string, ...args: string[]) {
	const report = JSON.parse((await run([source, "--json", ...args])).join("\n")) as Report;
	return {
		manual: report.items.filter((item) => item.status === "manual"),
		read: (path: string) => readFile(join(report.out, path), "utf8"),
		report,
	};
}

function refusal(pattern: RegExp) {
	return (error: unknown) => error instanceof ExpectedFailure && pattern.test(error.message);
}

async function listTree(directory: string): Promise<string[]> {
	const entries = await readdir(directory, { recursive: true, withFileTypes: true });
	return entries.filter((entry) => !entry.isDirectory()).map((entry) => relative(directory, join(entry.parentPath, entry.name))).sort();
}

const serve = 'Deno.serve(() => new Response("ok"));\n';

test("a rerun refuses to overwrite an output file you changed and writes nothing, and --force overwrites it", async () => {
	const source = await app({ "lib/a.ts": "export const a = 1;\n", "main.ts": serve });
	const { report } = await migrate(source);
	await writeFile(join(report.out, "main.ts"), "// my fix\n");
	await writeFile(join(source, "lib/a.ts"), "export const a = 2;\n");

	await assert.rejects(migrate(source), refusal(/main\.ts[\s\S]*--force/));
	assert.equal(await readFile(join(report.out, "lib/a.ts"), "utf8"), "export const a = 1;\n");

	await migrate(source, "--force");
	assert.match(await readFile(join(report.out, "main.ts"), "utf8"), /Deno\.serve/);
	assert.equal(await readFile(join(report.out, "lib/a.ts"), "utf8"), "export const a = 2;\n");
});

test("a rerun deletes the files it wrote that no longer come from the app, and keeps files you added", async () => {
	const source = await app({ "lib/old.ts": "export const old = 1;\n", "main.ts": serve });
	const { report } = await migrate(source);
	await writeTree(report.out, { ".dev.vars": "TOKEN=1\n", "extra.ts": "export {};\n" });
	await rm(join(source, "lib"), { recursive: true });

	const again = await migrate(source);
	assert.deepEqual(again.report.removed, ["lib/old.ts"]);
	const files = await listTree(report.out);
	assert.ok(!files.includes("lib/old.ts"), files.join(", "));
	assert.ok(files.includes(".dev.vars") && files.includes("extra.ts"), files.join(", "));
});

test("it never writes through a symlink in --out, even with --force", async () => {
	const source = await app({ "lib/a.ts": "export const a = 1;\n", "main.ts": serve });
	const { report } = await migrate(source);
	const elsewhere = join(root, `elsewhere-${apps}`);
	await mkdir(elsewhere);
	await rm(join(report.out, "lib"), { recursive: true });
	await symlink(elsewhere, join(report.out, "lib"));

	await assert.rejects(migrate(source), refusal(/symlink[\s\S]*\blib\b/));
	await assert.rejects(migrate(source, "--force"), refusal(/symlink[\s\S]*\blib\b/));
	assert.deepEqual(await readdir(elsewhere), []);
});

test("it never overwrites a file in --out that it did not write, even with --force", async () => {
	const source = await app({ "main.ts": serve });
	const { report } = await migrate(source);
	await writeTree(report.out, { "lib/new.ts": "mine\n" });
	await writeTree(source, { "lib/new.ts": "export const fresh = 1;\n" });

	await assert.rejects(migrate(source), refusal(/lib\/new\.ts/));
	await assert.rejects(migrate(source, "--force"), refusal(/lib\/new\.ts/));
	assert.equal(await readFile(join(report.out, "lib/new.ts"), "utf8"), "mine\n");
});

test("a manifest path outside --out, or not in canonical form, is an error and deletes nothing", async () => {
	const source = await app({ "main.ts": serve });
	const { report } = await migrate(source);
	const keep = join(dirname(report.out), `keep-${apps}.txt`);
	await writeFile(keep, "mine");
	const manifestFile = join(report.out, ".open-orange", "migrate-deno.json");
	const { files } = JSON.parse(await readFile(manifestFile, "utf8")) as { files: Record<string, string> };
	const keepHash = createHash("sha256").update("mine").digest("hex");
	for (const path of [`../${basename(keep)}`, keep, "lib/../main.ts", "./main.ts", "lib//a.ts", "lib\\a.ts", ""]) {
		await writeFile(manifestFile, JSON.stringify({ files: { ...files, [path]: keepHash } }));
		await assert.rejects(migrate(source), refusal(/manifest/), path);
	}
	assert.equal(await readFile(keep, "utf8"), "mine");
});

test("a symlink at --out, or an --out that resolves inside the app, is refused and the app does not change", async () => {
	const source = await app({ "main.ts": serve });
	await mkdir(join(source, "empty"));
	const intoApp = join(root, `into-app-${apps}`);
	await symlink(join(source, "empty"), intoApp);
	await assert.rejects(migrate(source, "--out", intoApp), refusal(/inside/));
	const outside = join(root, `outside-${apps}`);
	await mkdir(outside);
	const toOutside = join(root, `to-outside-${apps}`);
	await symlink(outside, toOutside);
	await assert.rejects(migrate(source, "--out", toOutside), refusal(/is a symlink/));
	assert.deepEqual(await readdir(outside), []);
	const parentLink = join(root, `parent-${apps}`);
	await symlink(source, parentLink);
	await assert.rejects(migrate(source, "--out", join(parentLink, "worker")), refusal(/inside/));
	assert.deepEqual(await listTree(source), ["main.ts"]);
	assert.deepEqual(await readdir(join(source, "empty")), []);
});

test("a rerun that finds a file where it needs a folder writes nothing, and runs once the file is gone", async () => {
	const source = await app({ "a.ts": "export const a = 1;\n", "main.ts": serve });
	const { report } = await migrate(source);
	await writeFile(join(report.out, "lib"), "in the way");
	await writeTree(source, { "a.ts": "export const a = 2;\n", "lib/new.ts": "export const n = 1;\n" });
	await assert.rejects(migrate(source), refusal(/\blib\b/));
	assert.equal(await readFile(join(report.out, "a.ts"), "utf8"), "export const a = 1;\n");
	await rm(join(report.out, "lib"));
	await migrate(source);
	assert.equal(await readFile(join(report.out, "a.ts"), "utf8"), "export const a = 2;\n");
});

test("--out inside the app, --out that is a file, and an --out that holds other files are refused", async () => {
	const source = await app({ "main.ts": serve });
	await assert.rejects(migrate(source, "--out", join(source, "worker")), refusal(/inside/));
	await writeFile(join(root, "a-file"), "x");
	await assert.rejects(migrate(source, "--out", join(root, "a-file")), refusal(/not a directory/));
	const foreign = await app({ "keep.txt": "mine" });
	await assert.rejects(migrate(source, "--out", foreign), refusal(/did not write/));
	assert.deepEqual(await listTree(foreign), ["keep.txt"]);
});

test("the app's own wrangler.jsonc, .dev.vars.example and deno-compat files never replace the generated ones, and .npmrc and .gitignore are merged", async () => {
	const source = await app({
		".dev.vars.example": "OLD=\n",
		".gitignore": "dist\n",
		".npmrc": "save-exact=true\n",
		"deno-compat/deno.ts": "export const Deno = {};\n",
		"main.ts": `import { camelCase } from "jsr:@luca/cases@1";\nconsole.log(camelCase(Deno.env.get("TOKEN") ?? ""));\n${serve}`,
		"wrangler.jsonc": "{}\n",
	});
	const { manual, read, report } = await migrate(source);
	assert.equal(new Set(report.files).size, report.files.length);
	assert.match(await read("wrangler.jsonc"), /"main": "\.\/deno-compat\/worker\.ts"/);
	assert.equal(await read(".dev.vars.example"), "TOKEN=\n");
	assert.match(await read("deno-compat/deno.ts"), /export function workerFor/);
	assert.deepEqual((await read(".npmrc")).trim().split("\n"), ["save-exact=true", "@jsr:registry=https://npm.jsr.io"]);
	const gitignore = (await read(".gitignore")).trim().split("\n");
	for (const line of ["dist", ".dev.vars*", "!.dev.vars.example", "node_modules", ".wrangler", ".open-orange/*"]) assert.ok(gitignore.includes(line), line);
	assert.ok(manual.some((item) => item.file === "wrangler.jsonc"), JSON.stringify(manual));
});

test("an unversioned import takes its version from deno.lock, a pinned version wins over none, and two versions of one package get one name each", async () => {
	const source = await app({
		"deno.lock": JSON.stringify({ specifiers: { "jsr:@hono/hono@*": "4.4.13", "npm:itty-router@*": "5.0.18" }, version: "4" }),
		"lib/v4.ts": 'export { z as z4 } from "npm:zod@4";\n',
		"main.ts": [
			'import { Hono } from "jsr:@hono/hono";',
			'import { z } from "npm:zod@3";',
			'import mime from "npm:mime";',
			'import "npm:pino";',
			'import pinoBrowser from "npm:pino@^9/browser";',
			serve,
		].join("\n"),
	});
	const { manual, read } = await migrate(source);
	const dependencies = JSON.parse(await read("package.json")).dependencies as Record<string, string>;
	assert.equal(dependencies["@hono/hono"], "npm:@jsr/hono__hono@4.4.13");
	assert.equal(dependencies.pino, "^9");
	assert.equal(dependencies.mime, "*");
	// The package.json entry of the package that a written file imports `binding` from.
	const resolvedImport = async (file: string, binding: string) => dependencies[new RegExp(`\\{ ${binding} \\} from "([^"]+)"`).exec(await read(file))?.[1] ?? ""];
	assert.equal(await resolvedImport("main.ts", "z"), "npm:zod@3");
	assert.equal(await resolvedImport("lib/v4.ts", "z as z4"), "npm:zod@4");
	assert.deepEqual(manual.map((item) => item.api), ["npm:mime"]);
});

test("an unversioned import locked to another major than an explicit import gets its own name, and one in the same range shares it", async () => {
	const source = await app({
		"deno.lock": JSON.stringify({ specifiers: { "npm:hono@*": "4.6.3", "npm:hono@^4.6.0": "4.6.3", "npm:zod@*": "3.25.76", "npm:zod@4": "4.1.0" }, version: "4" }),
		"lib/v4.ts": 'export { z as z4 } from "npm:zod@4";\n',
		"main.ts": ['import { z } from "npm:zod";', 'import { Hono } from "npm:hono";', 'import { cors } from "npm:hono@^4.6.0/cors";', serve].join("\n"),
	});
	const { read } = await migrate(source);
	const dependencies = JSON.parse(await read("package.json")).dependencies as Record<string, string>;
	const resolvedImport = async (file: string, binding: string) => dependencies[new RegExp(`\\{ ${binding} \\} from "([^"/]+)`).exec(await read(file))?.[1] ?? ""];
	assert.equal(await resolvedImport("main.ts", "z"), "npm:zod@3.25.76");
	assert.equal(await resolvedImport("lib/v4.ts", "z as z4"), "npm:zod@4");
	assert.equal(await resolvedImport("main.ts", "Hono"), "^4.6.0");
	assert.equal(await resolvedImport("main.ts", "cors"), "^4.6.0");
});

test("an import map entry for a node: built-in becomes that node: import", async () => {
	const source = await app({ "deno.json": JSON.stringify({ imports: { "path-alias": "node:path" } }), "main.ts": `import { join } from "path-alias";\nconsole.log(join("a"));\n${serve}` });
	const { read } = await migrate(source);
	assert.match(await read("main.ts"), /import \{ join \} from "node:path";/);
});

test("Deno-only imports, such as Hono's Deno adapter, are on the checklist", async () => {
	const source = await app({
		"main.ts": [
			'import { serveStatic } from "jsr:@hono/hono@^4/deno";',
			'import { upgradeWebSocket } from "npm:hono@^4/deno";',
			'import { exists } from "jsr:@std/fs@1";',
			'import { Hono } from "npm:hono@^4";',
			'import { serveStatic as fromPackageJson } from "hono/deno";',
			serve,
		].join("\n"),
	});
	const { manual } = await migrate(source);
	assert.deepEqual(manual.map((item) => `${item.line} ${item.api}`), ["1 jsr:@hono/hono@^4/deno", "2 npm:hono@^4/deno", "3 jsr:@std/fs@1", "5 hono/deno"]);
	assert.match(manual[0]?.note ?? "", /static assets/);
});

test("KV reads and writes at module scope, and KV writes a cron job does not await, are on the checklist", async () => {
	const source = await app({
		"main.ts": [
			"const kv = await Deno.openKv();",
			'const seed = await kv.get(["seed"]);',
			'kv.set(["boot"], Date.now());',
			'Deno.cron("tick", "* * * * *", () => { kv.set(["tick"], 1); });',
			'Deno.cron("tock", "* * * * *", async () => { await kv.set(["tock"], 1); });',
			'Deno.serve(async () => Response.json([seed, await kv.get(["seed"])]));',
		].join("\n"),
	});
	const { manual } = await migrate(source);
	assert.deepEqual(manual.map((item) => `${item.line} ${item.api}`), ["2 kv.get", "3 kv.set", "4 kv.set"]);
	assert.match(manual[2]?.note ?? "", /await/);
});

test("only the global Deno is rewritten: files with their own Deno stay as they are, and globalThis.Deno is on the checklist", async () => {
	const local = 'import { Deno } from "./fake.ts";\nexport const v = Deno.env.get("LOCAL");\n';
	const shadow = 'const Deno = { env: { get: () => "x" } };\nexport const y = Deno.env.get("SHADOW");\n';
	const keys = "export const o = { Deno: 1 };\nexport class K { Deno() {} }\nexport { o as Deno };\n";
	const source = await app({
		"bom.ts": '﻿export const z = Deno.env.get("BOM");\n',
		"lib/fake.ts": "export const Deno = {};\n",
		"lib/global.ts": 'export const g = globalThis.Deno?.env.get("G");\n',
		"lib/keys.ts": keys,
		"lib/local.ts": local,
		"lib/shadow.ts": shadow,
		"lib/ts.ts": 'export class A { constructor(public port = Deno.env.get("PORT")) {} }\nexport enum E { Host = Deno.env.get("HOST")!.length }\n',
		"main.ts": `#!/usr/bin/env -S deno run -A\n${serve}`,
	});
	const { manual, read } = await migrate(source, "--entry", "main.ts");
	assert.equal(await read("lib/local.ts"), local);
	assert.equal(await read("lib/shadow.ts"), shadow);
	assert.equal(await read("lib/keys.ts"), keys);
	assert.match(await read("lib/ts.ts"), /^import \{ Deno \} from "\.\.\/deno-compat\/deno\.ts";\n/);
	assert.match(await read("main.ts"), /^#!\/usr\/bin\/env -S deno run -A\nimport \{ Deno \} from "\.\/deno-compat\/deno\.ts";\nDeno\.serve/);
	assert.match(await read("bom.ts"), /^﻿import \{ Deno \}/);
	assert.equal(await read(".dev.vars.example"), "BOM=\nHOST=\nPORT=\n");
	assert.deepEqual(manual.map((item) => `${item.file} ${item.api}`), ["lib/global.ts globalThis.Deno"]);
});

test("a parameter or block variable named Deno keeps the shim for the global Deno in the rest of the file", async () => {
	const helpers = 'export function label(Deno: string) { return Deno; }\nexport function block() { { const Deno = 1; return Deno; } }\n';
	const source = await app({ "main.ts": `${helpers}Deno.serve(() => new Response(label("ok") + block()));\n` });
	const { read } = await migrate(source);
	assert.equal(await read("main.ts"), `import { Deno } from "./deno-compat/deno.ts";\n${helpers}Deno.serve(() => new Response(label("ok") + block()));\n`);
});

test("JSX settings keep their subpath, add the JSX package, and turn precompile into react-jsx", async () => {
	const preact = await app({ "deno.json": JSON.stringify({ compilerOptions: { jsx: "precompile", jsxImportSource: "npm:preact@^10" } }), "main.tsx": serve });
	const first = await migrate(preact);
	assert.deepEqual(JSON.parse(await first.read("tsconfig.json")).compilerOptions, { jsx: "react-jsx", jsxImportSource: "preact" });
	assert.equal(JSON.parse(await first.read("package.json")).dependencies.preact, "^10");

	const hono = await app({ "deno.json": JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "hono/jsx" }, imports: { "hono/": "jsr:@hono/hono@^4/" } }), "main.tsx": serve });
	const second = await migrate(hono);
	assert.equal(JSON.parse(await second.read("tsconfig.json")).compilerOptions.jsxImportSource, "@hono/hono/jsx");
	assert.equal(JSON.parse(await second.read("package.json")).dependencies["@hono/hono"], "npm:@jsr/hono__hono@^4");
	assert.match(await second.read(".npmrc"), /@jsr:registry/);
});

test("import map paths that start with / resolve from the app, strings with ,} survive deno.json, and only Deno.env calls name variables", async () => {
	const source = await app({
		"data,}.ts": "export const c = 1;\n",
		"deno.json": '{\n\t// comment\n\t"imports": { "@/": "/lib/", "comma": "./data,}.ts", },\n\t/* trailing */\n}\n',
		"lib/a.ts": "export const a = 1;\n",
		"main.ts": `import { a } from "@/a.ts";\nimport { c } from "comma";\nconsole.log("debug", Deno.env.toObject);\nconst t = Deno.env.get("TOKEN");\n${serve}`,
	});
	const { read } = await migrate(source);
	const main = await read("main.ts");
	assert.match(main, /from "\.\/lib\/a\.ts"/);
	assert.match(main, /from "\.\/data,\}\.ts"/);
	assert.equal(await read(".dev.vars.example"), "TOKEN=\n");

	const unterminated = await app({ "deno.json": '{ "imports": {} /* no end', "main.ts": serve });
	await assert.rejects(migrate(unterminated), refusal(/deno\.json/));
});

test("the report never prints the credentials, query or fragment of an import URL", async () => {
	const source = await app({ "main.ts": `import x from "https://user:secret@example.com/mod.ts?token=abc#frag";\nconsole.log(x);\n${serve}` });
	const { manual, report } = await migrate(source);
	assert.equal(manual[0]?.api, "https://example.com/mod.ts");
	assert.doesNotMatch(JSON.stringify(report), /secret|token=abc|frag/);
});

test("cron weekdays move to Cloudflare's numbers in ranges and lists, and a dropped backoffSchedule is on the checklist", async () => {
	const schedules = ["0 9 * * 1", "0 0 * * 1-5", "0 0 * * 5-7", "0 0 * * 0,6", "0 0 * * 7", "*/5 * * * *", "0 0 * * MON"];
	const source = await app({
		"main.ts": [
			...schedules.map((schedule, index) => `Deno.cron("job ${index}", "${schedule}", () => {});`),
			'Deno.cron("retry", "0 1 * * *", { backoffSchedule: [1000] }, () => {});',
			serve,
		].join("\n"),
	});
	const { manual, read, report } = await migrate(source);
	const wrangler = JSON.parse((await read("wrangler.jsonc")).replace(/^\/\/.*\n/, "")) as { compatibility_date: string; triggers: { crons: string[] } };
	assert.deepEqual(wrangler.triggers.crons, ["0 9 * * 2", "0 0 * * 2-6", "0 0 * * 1,6-7", "0 0 * * 1,7", "0 0 * * 1", "*/5 * * * *", "0 0 * * MON", "0 1 * * *"]);
	assert.equal(wrangler.compatibility_date, SUPPORTED_COMPATIBILITY_DATE);
	assert.match(report.items[0]?.note ?? "", /"0 9 \* \* 1" \(Deno\) is "0 9 \* \* 2" in Cloudflare's weekday numbers/);
	assert.deepEqual(manual.map((item) => `${item.line} ${item.api}`), ["8 backoffSchedule"]);
});

test("a missing import map file and an invalid package.json fail with a message instead of a crash", async () => {
	const noMap = await app({ "deno.json": '{ "importMap": "./import_map.json" }', "main.ts": serve });
	await assert.rejects(migrate(noMap), refusal(/import_map\.json/));
	const badPackage = await app({ "main.ts": serve, "package.json": "{ nope" });
	await assert.rejects(migrate(badPackage), refusal(/package\.json/));
});

test("the printed cd command is quoted for the shell", async () => {
	const source = await app({ "main.ts": serve });
	const lines = await run([source, "--out", join(root, "notes worker")]);
	assert.ok(lines.some((line) => line.trim() === `cd '${relative(process.cwd(), join(root, "notes worker"))}'`), lines.join("\n"));
});
