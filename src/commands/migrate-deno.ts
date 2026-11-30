import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import ignore from "ignore";
import type { parseSync } from "oxc-parser";

import { ExpectedFailure } from "../cli/issue-report.js";
import { createTheme } from "../cli/theme.js";
import { SUPPORTED_COMPATIBILITY_DATE } from "../config/profile.js";
import type { MigrateCommandIo } from "./migrate.js";
import { writeMigrationOutput } from "./migrate-deno-output.js";

// `orange migrate deno`: turns a Deno Deploy app into a plain Cloudflare Workers project. The copy
// imports `Deno` from the vendored `deno-compat/` files, so it runs on Orange and on Cloudflare.

const vendoredFiles = fileURLToPath(new URL("./deno-compat/", import.meta.url));
const generatedHeader = "// Written by `orange migrate deno`.";
const scriptExtensions = new Set([".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);
const skippedNames = new Set([".deno", ".git", ".open-orange", ".wrangler", "deno.json", "deno.jsonc", "deno.lock", "node_modules"]);
const entryCandidates = ["main.ts", "main.tsx", "main.js", "server.ts", "server.js", "mod.ts", "index.ts", "index.js", "src/main.ts", "src/index.ts"];
// deno.json keys that have no meaning for a Worker, or that this command translates.
const handledConfigKeys = new Set(["$schema", "bench", "compilerOptions", "deploy", "exclude", "exports", "fmt", "importMap", "imports", "license", "lint", "lock", "name", "nodeModulesDir", "publish", "tasks", "test", "unstable", "version", "workspace"]);
const supportedEnvMethods = new Set(["delete", "get", "has", "set", "toObject"]);
// Deno KV calls that read or write the database.
const kvIoMethods = new Set(["commit", "delete", "get", "getMany", "list", "set"]);
const jsrRegistry = "@jsr:registry=https://npm.jsr.io";
const gitignoreLines = [".dev.vars*", "!.dev.vars.example", "node_modules", ".wrangler", ".open-orange/*", "!.open-orange/migrate-deno.json"];

export interface DenoMigrationItem {
	api: string;
	column: number;
	file: string;
	line: number;
	note: string;
	status: "manual" | "migrated";
}

interface ImportMap {
	directory: string;
	entries: Record<string, string>;
}

interface PackageSpecifier {
	kind: "jsr" | "npm";
	name: string;
	subpath: string;
	// Undefined when the import names no version, or `*`.
	version: string | undefined;
}

// Where each `npm:` and `jsr:` package of the app comes from in package.json.
interface Dependencies {
	// `${kind}:${name}`, then the import's version or "" for none, to the name the Worker imports.
	importNames: Map<string, Map<string, string>>;
	// The package.json dependencies: name to version or `npm:` alias.
	manifest: Map<string, string>;
	// `${kind}:${name}` of each package that no import or deno.lock gives a version.
	unpinned: Set<string>;
}

interface MigrationState {
	crons: string[];
	dependencies: Dependencies;
	envNames: Set<string>;
	items: DenoMigrationItem[];
	usesJsr: boolean;
	usesKv: boolean;
	hasServe: boolean;
}

type Node = { [key: string]: unknown; end: number; start: number; type: string };

function isNode(value: unknown): value is Node {
	return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

// Type positions name `Deno.Kv` and friends, which need no change.
const typeOnlyKeys = new Set(["implements", "returnType", "superTypeArguments", "typeAnnotation", "typeArguments", "typeParameters"]);
const expressionWrappers = new Set(["TSAsExpression", "TSInstantiationExpression", "TSNonNullExpression", "TSSatisfiesExpression", "TSTypeAssertion"]);
// TypeScript nodes that hold code that runs.
const valueTypeScriptNodes = new Set(["TSEnumBody", "TSEnumDeclaration", "TSEnumMember", "TSExportAssignment", "TSModuleBlock", "TSModuleDeclaration", "TSParameterProperty"]);

function walk(node: Node, visit: (node: Node, parents: readonly Node[]) => void, parents: Node[] = []): void {
	if (node.type.startsWith("TS") && !expressionWrappers.has(node.type) && !valueTypeScriptNodes.has(node.type)) return;
	// `declare` statements emit no code.
	if (node.declare === true) return;
	visit(node, parents);
	parents.push(node);
	for (const [key, value] of Object.entries(node)) {
		if (typeOnlyKeys.has(key) || (expressionWrappers.has(node.type) && key !== "expression")) continue;
		if (Array.isArray(value)) {
			for (const child of value) if (isNode(child)) walk(child, visit, parents);
		} else if (isNode(value)) {
			walk(value, visit, parents);
		}
	}
	parents.pop();
}

function propertyName(member: Node): string | undefined {
	const property = member.property as Node;
	if (member.computed !== true && property.type === "Identifier") return property.name as string;
	if (property.type === "Literal" && typeof property.value === "string") return property.value;
	return undefined;
}

function isDenoMember(node: Node): boolean {
	return node.type === "MemberExpression" && (node.object as Node).type === "Identifier" && (node.object as Node).name === "Deno";
}

function isFunction(node: Node): boolean {
	return node.type === "ArrowFunctionExpression" || node.type === "FunctionDeclaration" || node.type === "FunctionExpression";
}

function stringLiteral(node: unknown): string | undefined {
	if (!isNode(node)) return undefined;
	if (node.type === "Literal" && typeof node.value === "string") return node.value;
	if (node.type === "TemplateLiteral" && (node.expressions as unknown[]).length === 0) {
		return ((node.quasis as Node[])[0]?.value as { cooked?: string } | undefined)?.cooked;
	}
	return undefined;
}

// Where an identifier is the name of a property, key, label or import, not a reference to a variable.
function isNameOnly(node: Node, parent: Node | undefined): boolean {
	if (parent === undefined) return false;
	switch (parent.type) {
		case "MemberExpression":
			return parent.property === node && parent.computed !== true;
		case "AccessorProperty":
		case "MethodDefinition":
		case "Property":
		case "PropertyDefinition":
			return parent.key === node && parent.computed !== true;
		case "BreakStatement":
		case "ContinueStatement":
		case "LabeledStatement":
			return parent.label === node;
		case "ExportSpecifier":
			return parent.exported === node && parent.local !== node;
		case "ImportSpecifier":
			return parent.imported === node && parent.local !== node;
		case "TSEnumMember":
			return parent.id === node;
		default:
			return false;
	}
}

// Nodes that hold the `let`, `const`, class and function declarations directly inside them.
const blockScopeTypes = new Set(["BlockStatement", "ForInStatement", "ForOfStatement", "ForStatement", "Program", "StaticBlock", "SwitchStatement", "TSModuleBlock"]);

// When the identifier declares a variable, parameter, function, class, or import, the node whose
// scope it is declared in. `parents` is the path from the program to the identifier.
function declarationScope(node: Node, parents: readonly Node[]): Node | undefined {
	let child = node;
	let index = parents.length - 1;
	// Out of destructuring, such as `const { a: [Deno] } = x`, to what holds the pattern.
	for (;;) {
		const parent = parents[index];
		if (parent === undefined) return undefined;
		const inPattern =
			parent.type === "ArrayPattern" ||
			parent.type === "ObjectPattern" ||
			parent.type === "RestElement" ||
			(parent.type === "AssignmentPattern" && parent.left === child) ||
			(parent.type === "Property" && parent.value === child && parents[index - 1]?.type === "ObjectPattern");
		if (!inPattern) break;
		child = parent;
		index -= 1;
	}
	const parent = parents[index] as Node;
	const nearest = (from: number, matches: (node: Node) => boolean): Node | undefined => parents.slice(0, from + 1).findLast(matches) ?? parents[0];
	const isBlockScope = (node: Node) => blockScopeTypes.has(node.type);
	switch (parent.type) {
		case "VariableDeclarator":
			if (parent.id !== child) return undefined;
			return parents[index - 1]?.kind === "var" ? nearest(index - 2, (node) => isFunction(node) || node.type === "Program") : nearest(index - 2, isBlockScope);
		case "ArrowFunctionExpression":
		case "FunctionDeclaration":
		case "FunctionExpression":
			if ((parent.params as unknown[]).includes(child)) return parent;
			if (parent.id !== child) return undefined;
			return parent.type === "FunctionDeclaration" ? nearest(index - 1, isBlockScope) : parent;
		case "ClassDeclaration":
		case "TSEnumDeclaration":
		case "TSModuleDeclaration":
			return parent.id === child ? nearest(index - 1, isBlockScope) : undefined;
		case "ClassExpression":
			return parent.id === child ? parent : undefined;
		case "CatchClause":
			return parent.param === child ? parent : undefined;
		case "ImportDefaultSpecifier":
		case "ImportNamespaceSpecifier":
		case "ImportSpecifier":
			return parent.local === child ? parents[0] : undefined;
		case "TSParameterProperty":
			return parent.parameter === child ? parents[index - 1] : undefined;
		default:
			return undefined;
	}
}

// The scopes that declare their own `Deno`. A reference inside one of them is not the global.
function localDenoScopes(program: Node): Set<Node> {
	const scopes = new Set<Node>();
	walk(program, (node, parents) => {
		const scope = node.type === "Identifier" && node.name === "Deno" ? declarationScope(node, parents) : undefined;
		if (scope !== undefined) scopes.add(scope);
	});
	return scopes;
}

function toPosix(path: string): string {
	return path.split(sep).join("/");
}

function relativeImport(fromFile: string, toFile: string): string {
	const path = toPosix(relative(dirname(fromFile), toFile));
	return path.startsWith(".") ? path : `./${path}`;
}

function isInside(root: string, path: string): boolean {
	const fromRoot = relative(root, path);
	return fromRoot !== "" && fromRoot.split(sep)[0] !== ".." && !isAbsolute(fromRoot);
}

// Cloudflare numbers weekdays 1 (Sunday) to 7 (Saturday); Deno, like most cron, 0 (Sunday) to 6, and
// 7 also for Sunday. Each listed day moves to Cloudflare's number, and runs of days become ranges.
// Weekday names, such as MON, mean the same in both and do not change.
// https://developers.cloudflare.com/workers/configuration/cron-triggers/#supported-cron-expressions
export function cloudflareCron(schedule: string): string {
	const fields = schedule.trim().split(/\s+/);
	const weekday = fields[4];
	if (fields.length !== 5 || weekday === undefined || weekday === "*" || !/^[\d,*/-]+$/.test(weekday)) return schedule;
	const days = new Set<number>();
	for (const item of weekday.split(",")) {
		const match = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
		if (match === null) return schedule;
		const from = match[1] === "*" ? 0 : Number(match[2]);
		const to = match[3] !== undefined ? Number(match[3]) : match[1] === "*" || match[4] !== undefined ? 6 : from;
		const step = Number(match[4] ?? 1);
		if (from > 7 || to > 7 || from > to || step < 1) return schedule;
		for (let day = from; day <= to; day += step) days.add((day % 7) + 1);
	}
	const sorted = [...days].sort((a, b) => a - b);
	const parts: string[] = [];
	for (let index = 0; index < sorted.length; ) {
		let last = index;
		while (last + 1 < sorted.length && sorted[last + 1] === (sorted[last] ?? 0) + 1) last += 1;
		parts.push(last > index ? `${sorted[index]}-${sorted[last]}` : String(sorted[index]));
		index = last + 1;
	}
	return [...fields.slice(0, 4), parts.join(",")].join(" ");
}

const manualHints: Record<string, string> = {
	Command: "Workers cannot start processes.",
	args: "A Worker has no command-line arguments.",
	cwd: "A Worker has no working directory.",
	exit: "A Worker cannot exit. Return a response instead.",
	listen: "Workers serve HTTP through the fetch handler. Use Deno.serve.",
	run: "Workers cannot start processes.",
	upgradeWebSocket: "Use WebSocketPair, or a Durable Object for shared sockets.",
};

function manualHint(name: string): string {
	if (manualHints[name] !== undefined) return manualHints[name];
	if (/^(?:chmod|copyFile|create|link|lstat|makeTemp|mkdir|open|read|realPath|remove|rename|stat|symlink|truncate|utime|watchFs|write)/.test(name)) {
		return "Read files that ship with the app from static assets or R2. node:fs also runs on Orange.";
	}
	return "Workers have no equivalent. Replace or remove it.";
}

// Packages, or package subpaths, whose code calls the Deno namespace, which they find as a global.
// The `Deno` import that this command adds to the app's files does not reach them.
function denoOnlyHint(name: string, subpath: string): string | undefined {
	if (subpath === "/deno" || subpath.endsWith("/deno")) {
		return `${name}${subpath} is ${name}'s Deno adapter, and fails on Workers with "Deno is not defined". Use its Workers adapter instead, and serve static files with Workers static assets (assets in wrangler.jsonc).`;
	}
	if (name === "@std/fs" || (name === "@std/http" && subpath.startsWith("/file-server"))) {
		return `${name}${subpath} reads files with Deno APIs. Serve files that ship with the app with Workers static assets (assets in wrangler.jsonc), or read them with node:fs.`;
	}
	if (name === "@std/dotenv") return "@std/dotenv reads .env files with Deno APIs. A Worker gets its vars and secrets from .dev.vars and wrangler.jsonc: use Deno.env.get().";
	return undefined;
}

function parseSpecifier(specifier: string): PackageSpecifier | undefined {
	const match = /^(npm|jsr):\/?((?:@[^/@]+\/)?[^/@]+)(?:@([^/]*))?(\/.*)?$/.exec(specifier);
	if (match === null) return undefined;
	const version = match[3] === "" || match[3] === "*" ? undefined : match[3];
	return { kind: match[1] as "jsr" | "npm", name: match[2] ?? "", subpath: match[4] ?? "", version };
}

// The npm name of a package: JSR packages install through JSR's npm registry as @jsr/scope__name.
function npmName(kind: PackageSpecifier["kind"], name: string): string {
	if (kind === "npm") return name;
	const [scope, pkg] = name.slice(1).split("/");
	return `@jsr/${scope}__${pkg}`;
}

// Resolves a specifier with the app's import map, as Deno does: an exact key, else the longest key
// that ends with "/" and prefixes it.
function applyImportMap(specifier: string, importMap: ImportMap): { resolved: string; fromMap: boolean } {
	const exact = importMap.entries[specifier];
	if (exact !== undefined) return { fromMap: true, resolved: exact };
	const prefix = Object.keys(importMap.entries)
		.filter((key) => key.endsWith("/") && specifier.startsWith(key))
		.sort((a, b) => b.length - a.length)[0];
	if (prefix === undefined) return { fromMap: false, resolved: specifier };
	return { fromMap: true, resolved: `${importMap.entries[prefix]}${specifier.slice(prefix.length)}` };
}

// A URL without its credentials, query and fragment, which can hold secrets.
function redactUrl(specifier: string): string {
	try {
		const url = new URL(specifier);
		return `${url.protocol}//${url.host}${url.pathname}`;
	} catch {
		return specifier.replace(/[?#].*$/, "");
	}
}

// The versions a deno.lock resolved: by `${kind}:${name}` for an import with no version, and by
// `${kind}:${name}@${range}` for one with a range. Lockfile v4 and later map "npm:pkg@*" to
// "1.2.3"; v3 maps "npm:pkg" to "npm:pkg@1.2.3".
function lockedVersions(lock: unknown): Map<string, string> {
	const versions = new Map<string, string>();
	if (!isRecord(lock)) return versions;
	const v3 = isRecord(lock.packages) && isRecord(lock.packages.specifiers) ? lock.packages.specifiers : undefined;
	const specifiers = isRecord(lock.specifiers) ? lock.specifiers : (v3 ?? {});
	for (const [specifier, locked] of Object.entries(specifiers)) {
		const parsed = parseSpecifier(specifier);
		if (parsed === undefined || typeof locked !== "string") continue;
		const version = specifiers === v3 ? locked.slice(locked.lastIndexOf("@") + 1) : locked;
		// npm versions can carry their peer dependencies, as in "18.3.1_react@18.3.1".
		const key = `${parsed.kind}:${parsed.name}${parsed.version === undefined ? "" : `@${parsed.version}`}`;
		versions.set(key, version.split("_")[0] ?? version);
	}
	return versions;
}

// Whether an import of `range` gets the release `release`: as deno.lock says, else when the
// range's major version is the release's.
function sameRelease(range: string, lockedRange: string | undefined, release: string): boolean {
	if (lockedRange !== undefined) return lockedRange === release;
	return /^[\^~=v]*(\d+)/.exec(range)?.[1] === release.split(".")[0];
}

// Gives each package one package.json entry per version. An import with no version shares an
// explicit import's entry when both resolve to one release, else takes deno.lock's version, else
// any explicit version. Two versions of one package get one alias each.
function resolveDependencies(uses: ReadonlyMap<string, PackageSpecifier[]>, locked: ReadonlyMap<string, string>): Dependencies {
	const dependencies: Dependencies = { importNames: new Map(), manifest: new Map(), unpinned: new Set() };
	for (const [key, imports] of uses) {
		const { kind, name } = imports[0] as PackageSpecifier;
		const pinned = [...new Set(imports.map((use) => use.version).filter((version) => version !== undefined))].sort();
		let unversioned: string | undefined;
		if (imports.some((use) => use.version === undefined)) {
			const release = locked.get(key);
			unversioned = release === undefined ? pinned[0] : (pinned.find((range) => sameRelease(range, locked.get(`${key}@${range}`), release)) ?? release);
			if (unversioned === undefined) {
				dependencies.unpinned.add(key);
				unversioned = "*";
			}
		}
		const versions = [...new Set([...pinned, ...(unversioned === undefined ? [] : [unversioned])])];
		const names = new Map<string, string>();
		for (const version of versions) {
			let alias = name;
			if (versions.length > 1) {
				alias = `${name}-${version.replace(/[^a-z0-9.]+/gi, "-").replace(/^-+|-+$/g, "") || "latest"}`;
				while (dependencies.manifest.has(alias)) alias = `${alias}-alt`;
			}
			const target = npmName(kind, name);
			dependencies.manifest.set(alias, alias === target ? version : `npm:${target}@${version}`);
			names.set(version, alias);
		}
		if (unversioned !== undefined) names.set("", names.get(unversioned) ?? name);
		dependencies.importNames.set(key, names);
	}
	return dependencies;
}

function packageName(dependencies: Dependencies, parsed: PackageSpecifier): string {
	return dependencies.importNames.get(`${parsed.kind}:${parsed.name}`)?.get(parsed.version ?? "") ?? parsed.name;
}

// The specifier the Worker imports instead, or undefined to keep it.
function rewriteSpecifier(specifier: string, file: string, outputRoot: string, importMap: ImportMap, state: MigrationState, report: (api: string, status: DenoMigrationItem["status"], note: string) => void): string | undefined {
	const { fromMap, resolved } = applyImportMap(specifier, importMap);
	const parsed = parseSpecifier(resolved);
	if (parsed !== undefined) {
		if (parsed.kind === "jsr") state.usesJsr = true;
		const name = packageName(state.dependencies, parsed);
		const key = `${parsed.kind}:${parsed.name}`;
		if (state.dependencies.unpinned.delete(key)) {
			report(specifier, "manual", `Names no version, and deno.lock has none for it, so the install gets the newest. Set its version in package.json.`);
		}
		const hint = denoOnlyHint(parsed.name, parsed.subpath);
		if (hint !== undefined) report(specifier, "manual", hint);
		if (specifier.startsWith(`${parsed.kind}:`)) {
			const as = name === parsed.name ? "" : ` as ${name}, since the app imports more than one version of it`;
			report(specifier, "migrated", `Imports ${parsed.name}${parsed.subpath}${as} from package.json.`);
		}
		const bare = `${name}${parsed.subpath}`;
		return bare === specifier ? undefined : bare;
	}
	if (/^https?:\/\//.test(resolved)) {
		report(redactUrl(specifier), "manual", "Workers cannot import from a URL. Add the package to package.json and import it by name.");
		return undefined;
	}
	// A package that package.json names, as Deno 2 allows.
	const bare = /^((?:@[^/]+\/)?[^./:][^/:]*)(\/.*)?$/.exec(resolved);
	const hint = bare === null ? undefined : denoOnlyHint(bare[1] ?? "", bare[2] ?? "");
	if (hint !== undefined) report(specifier, "manual", hint);
	// A map entry to a Node built-in or a package name: the Worker imports that directly.
	if (fromMap && (resolved.startsWith("node:") || bare !== null)) return resolved === specifier ? undefined : resolved;
	if (fromMap && resolved.startsWith("/")) return relativeImport(file, join(outputRoot, resolved));
	if (fromMap && (resolved.startsWith("./") || resolved.startsWith("../"))) return relativeImport(file, resolve(importMap.directory, resolved));
	return undefined;
}

function lineStarts(source: string): number[] {
	const starts = [0];
	for (let index = 0; index < source.length; index += 1) if (source[index] === "\n") starts.push(index + 1);
	return starts;
}

function position(starts: readonly number[], offset: number): { column: number; line: number } {
	let low = 0;
	let high = starts.length - 1;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if ((starts[middle] ?? 0) <= offset) low = middle;
		else high = middle - 1;
	}
	return { column: offset - (starts[low] ?? 0) + 1, line: low + 1 };
}

interface Edit {
	end: number;
	start: number;
	text: string;
}

// The names that hold a database from `await Deno.openKv()`, in any file. Their calls are checked.
function kvVariableNames(program: Node): Set<string> {
	const names = new Set<string>();
	walk(program, (node) => {
		if (node.type !== "VariableDeclarator" || (node.id as Node).type !== "Identifier" || !isNode(node.init)) return;
		const init = node.init.type === "AwaitExpression" ? (node.init.argument as Node) : node.init;
		if (init.type === "CallExpression" && isDenoMember(init.callee as Node) && propertyName(init.callee as Node) === "openKv") {
			names.add((node.id as Node).name as string);
		}
	});
	return names;
}

interface ParsedFile {
	bom: boolean;
	path: string;
	program: Node;
	source: string;
}

function importSource(node: Node): Node | undefined {
	const source = node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration" || node.type === "ImportExpression" ? node.source : undefined;
	return isNode(source) && stringLiteral(source) !== undefined ? source : undefined;
}

// Each `npm:` and `jsr:` package that the files import, by `${kind}:${name}`.
function packageUses(files: readonly ParsedFile[], importMap: ImportMap, extra: readonly string[]): Map<string, PackageSpecifier[]> {
	const uses = new Map<string, PackageSpecifier[]>();
	const add = (specifier: string) => {
		const parsed = parseSpecifier(applyImportMap(specifier, importMap).resolved);
		if (parsed !== undefined) uses.set(`${parsed.kind}:${parsed.name}`, [...(uses.get(`${parsed.kind}:${parsed.name}`) ?? []), parsed]);
	};
	for (const file of files) {
		walk(file.program, (node) => {
			const source = importSource(node);
			if (source !== undefined) add(stringLiteral(source) as string);
		});
	}
	for (const specifier of extra) add(specifier);
	return uses;
}

// The Deno.cron handler that `parents` (the path to a node) runs in, if any.
function inCronHandler(parents: readonly Node[]): boolean {
	return parents.some((node, index) => {
		const call = parents[index - 1];
		return isFunction(node) && call?.type === "CallExpression" && isDenoMember(call.callee as Node) && propertyName(call.callee as Node) === "cron" && (call.arguments as unknown[]).includes(node);
	});
}

function migrateModule(file: ParsedFile, sourceRoot: string, outputRoot: string, isEntry: boolean, importMap: ImportMap, kvNames: ReadonlySet<string>, state: MigrationState): { exportsDefault: boolean; text: string } {
	const starts = lineStarts(file.source);
	const relativePath = toPosix(relative(sourceRoot, file.path));
	const outputPath = join(outputRoot, relative(sourceRoot, file.path));
	const edits: Edit[] = [];
	// Code with its own `Deno` in scope keeps it: only the global becomes the import.
	const localScopes = localDenoScopes(file.program);
	let usesDeno = false;
	let exportsDefault = false;
	const report = (node: Node) => (api: string, status: DenoMigrationItem["status"], note: string) => {
		state.items.push({ api, ...position(starts, node.start), file: relativePath, note, status });
	};

	walk(file.program, (node, parents) => {
		const parent = parents.at(-1);
		if (node.type === "ExportDefaultDeclaration") exportsDefault = true;
		if (node.type === "ExportSpecifier" && ((node.exported as Node).name ?? (node.exported as Node).value) === "default") exportsDefault = true;
		const source = importSource(node);
		if (source !== undefined) {
			const rewritten = rewriteSpecifier(stringLiteral(source) as string, outputPath, outputRoot, importMap, state, report(source));
			if (rewritten !== undefined) edits.push({ end: source.end, start: source.start, text: JSON.stringify(rewritten) });
			return;
		}
		if (node.type === "MemberExpression" && (node.object as Node).type === "MetaProperty" && propertyName(node) === "main") {
			edits.push({ end: node.end, start: node.start, text: String(isEntry) });
			report(node)("import.meta.main", "migrated", `Is ${isEntry} in the Worker.`);
			return;
		}
		if (node.type === "MemberExpression" && (node.object as Node).type === "Identifier" && ["globalThis", "self", "window"].includes((node.object as Node).name as string) && propertyName(node) === "Deno") {
			report(node)(`${(node.object as Node).name}.Deno`, "manual", "Is undefined in a Worker. Use Deno, which this command then imports from deno-compat/deno.ts.");
			return;
		}
		if (node.type === "NewExpression" && (node.callee as Node).type === "Identifier" && (node.callee as Node).name === "BroadcastChannel") {
			report(node)("BroadcastChannel", "manual", "Workers do not share a BroadcastChannel between instances. Use a Durable Object.");
			return;
		}
		if (node.type === "CallExpression" && (node.callee as Node).type === "MemberExpression") {
			const callee = node.callee as Node;
			const method = propertyName(callee);
			// `kv.watch()`, and `kv.atomic().check(...).enqueue()` down the chain to `kv`.
			let receiver = callee.object as Node;
			while (receiver.type === "CallExpression" || receiver.type === "MemberExpression") {
				receiver = (receiver.type === "CallExpression" ? receiver.callee : receiver.object) as Node;
			}
			const onKv = receiver.type === "Identifier" && kvNames.has(receiver.name as string);
			// The last call of a chain, such as commit() in kv.atomic().set(...).commit().
			const endsChain = !(parent?.type === "MemberExpression" && parent.object === node);
			if (method === "listenQueue" || (onKv && (method === "enqueue" || method === "watch"))) {
				report(node)(`kv.${method}`, "manual", "Deno KV queues and watch() do not run on Workers. Use Cloudflare Queues or a Durable Object alarm.");
			} else if (onKv && endsChain && method !== undefined && kvIoMethods.has(method)) {
				if (!parents.some(isFunction)) {
					report(node)(`kv.${method}`, "manual", "Runs at module scope, while the Worker's modules load, where Workers allow no storage calls. Move it into the Deno.serve handler or a Deno.cron job.");
				} else if ((parent?.type === "ExpressionStatement" || (parent?.type === "UnaryExpression" && parent.operator === "void")) && inCronHandler(parents)) {
					report(node)(`kv.${method}`, "manual", "Is not awaited in a Deno.cron job. The scheduled handler ends when the job returns, so the call can be lost on Cloudflare: await it.");
				}
			}
		}
		if (node.type !== "Identifier" || node.name !== "Deno" || isNameOnly(node, parent) || parents.some((scope) => localScopes.has(scope))) return;
		usesDeno = true;
		if (parent === undefined || !isDenoMember(parent) || parent.object !== node) {
			report(node)("Deno", "manual", "Uses Deno as a value. It is now the partial Deno in deno-compat/deno.ts.");
			return;
		}
		const name = propertyName(parent) ?? "[computed]";
		const grandparent = parents.at(-2);
		const call = grandparent?.type === "CallExpression" && grandparent.callee === parent ? grandparent : undefined;
		const at = report(parent);
		if (name === "serve") {
			state.hasServe = true;
			at("Deno.serve", "migrated", "Runs as the Worker's fetch handler.");
		} else if (name === "env") {
			const method = grandparent?.type === "MemberExpression" && grandparent.object === parent ? propertyName(grandparent) : undefined;
			if (method === undefined || !supportedEnvMethods.has(method)) {
				at(`Deno.env.${method ?? "[value]"}`, "manual", "Use Deno.env.get(), or env from cloudflare:workers.");
				return;
			}
			const envCall = parents.at(-3);
			const variable = envCall?.type === "CallExpression" && envCall.callee === grandparent ? stringLiteral((envCall.arguments as unknown[])[0]) : undefined;
			if (variable !== undefined) state.envNames.add(variable);
			at(`Deno.env.${method}`, "migrated", variable === undefined ? "Reads the Worker's vars and secrets." : `Reads ${variable} from the Worker's vars and secrets.`);
		} else if (name === "cron") {
			const args = (call?.arguments ?? []) as Node[];
			const schedule = stringLiteral(args[1]);
			if (call === undefined || schedule === undefined) {
				at("Deno.cron", "manual", "Its schedule is not a cron string. Write it as one and add it to triggers.crons in wrangler.jsonc.");
				return;
			}
			const options = args.length > 3 ? args[2] : undefined;
			if (options?.type === "ObjectExpression" && (options.properties as Node[]).some((property) => property.type === "Property" && ((property.key as Node).name ?? (property.key as Node).value) === "backoffSchedule")) {
				report(options)("backoffSchedule", "manual", "Workers do not retry a failed cron run, so backoffSchedule does not apply. Retry inside the job if it must.");
			}
			const workersSchedule = cloudflareCron(schedule);
			state.crons.push(workersSchedule);
			if (workersSchedule === schedule) {
				at("Deno.cron", "migrated", `Runs from the scheduled handler on "${schedule}".`);
			} else {
				const argument = args[1] as Node;
				edits.push({ end: argument.end, start: argument.start, text: JSON.stringify(workersSchedule) });
				at("Deno.cron", "migrated", `Runs from the scheduled handler: "${schedule}" (Deno) is "${workersSchedule}" in Cloudflare's weekday numbers.`);
			}
		} else if (name === "openKv") {
			state.usesKv = true;
			at("Deno.openKv", "migrated", "Stores its data in the DenoKvStore Durable Object.");
		} else if (name === "KvU64") {
			at("Deno.KvU64", "migrated", "Is KvU64 from deno-compat/kv.ts.");
		} else {
			at(`Deno.${name}`, "manual", manualHint(name));
		}
	});

	if (usesDeno) {
		const line = `import { Deno } from ${JSON.stringify(relativeImport(outputPath, join(outputRoot, "deno-compat", "deno.ts")))};`;
		// After a shebang, which must stay the first line.
		const hashbang = file.program.hashbang as Node | null;
		edits.push(hashbang ? { end: hashbang.end, start: hashbang.end, text: `\n${line}` } : { end: 0, start: 0, text: `${line}\n` });
	}
	let text = file.source;
	for (const edit of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
	return { exportsDefault, text: file.bom ? `﻿${text}` : text };
}

// JSON with comments and trailing commas, as deno.json allows. Strings stay as they are.
function parseJsonc(text: string, path: string): unknown {
	let json = "";
	// Where the last comma is in `json`, while only whitespace follows it.
	let comma: number | undefined;
	for (let index = 0; index < text.length; ) {
		const character = text[index] ?? "";
		if (character === '"') {
			let end = index + 1;
			while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
			json += text.slice(index, end + 1);
			comma = undefined;
			index = end + 1;
		} else if (text.startsWith("//", index)) {
			const end = text.indexOf("\n", index);
			index = end === -1 ? text.length : end;
		} else if (text.startsWith("/*", index)) {
			const end = text.indexOf("*/", index + 2);
			if (end === -1) throw new ExpectedFailure(`${path} is not valid JSON: a /* comment has no end.`);
			index = end + 2;
		} else {
			if ((character === "}" || character === "]") && comma !== undefined) json = json.slice(0, comma) + json.slice(comma + 1);
			if (character === ",") comma = json.length;
			else if (!/\s/.test(character)) comma = undefined;
			json += character;
			index += 1;
		}
	}
	try {
		return JSON.parse(json);
	} catch (error) {
		throw new ExpectedFailure(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function exists(path: string): Promise<boolean> {
	return stat(path).then(
		() => true,
		() => false,
	);
}

async function readDenoConfig(sourceRoot: string): Promise<{ config: Record<string, unknown>; path?: string }> {
	for (const name of ["deno.json", "deno.jsonc"]) {
		const path = join(sourceRoot, name);
		if (await exists(path)) {
			const config = parseJsonc(await readFile(path, "utf8"), path);
			return { config: isRecord(config) ? config : {}, path };
		}
	}
	return { config: {} };
}

async function findEntry(sourceRoot: string, config: Record<string, unknown>, entryOption: string | undefined): Promise<string> {
	const deploy = isRecord(config.deploy) ? config.deploy : {};
	const tasks = isRecord(config.tasks) ? config.tasks : {};
	const fromTask = [tasks.start, tasks.serve, tasks.dev]
		.map((task) => (typeof task === "string" ? /\bdeno\s+(?:run|serve)\b.*?\s([\w./-]+\.[jt]sx?)\b/.exec(task)?.[1] : undefined))
		.find((path) => path !== undefined);
	const candidates = [entryOption, typeof deploy.entrypoint === "string" ? deploy.entrypoint : undefined, fromTask, ...entryCandidates].filter((path) => path !== undefined);
	for (const candidate of candidates) {
		const path = resolve(sourceRoot, candidate);
		if (await exists(path)) return path;
		if (candidate === entryOption) throw new ExpectedFailure(`--entry ${entryOption} does not exist in ${sourceRoot}.`);
	}
	throw new ExpectedFailure(`Found no entry module in ${sourceRoot}. Pass it with --entry <file>, such as --entry main.ts.`);
}

async function listFiles(sourceRoot: string): Promise<string[]> {
	const rules = ignore().add(await readFile(join(sourceRoot, ".gitignore"), "utf8").catch(() => ""));
	const files: string[] = [];
	const visit = async (directory: string): Promise<void> => {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			const relativePath = toPosix(relative(sourceRoot, path));
			if (skippedNames.has(entry.name) || rules.ignores(entry.isDirectory() ? `${relativePath}/` : relativePath)) continue;
			if (entry.isDirectory()) await visit(path);
			else if (entry.isFile()) files.push(path);
		}
	};
	await visit(sourceRoot);
	return files.sort();
}

function workerName(config: Record<string, unknown>, sourceRoot: string): string {
	const name = typeof config.name === "string" ? config.name.replace(/^@[^/]+\//, "") : basename(sourceRoot);
	return name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63) || "deno-app";
}

function renderWorkerEntry(entry: string, exportsDefault: boolean, usesKv: boolean): string {
	return [
		generatedHeader,
		"// The Worker's entry: it runs the Deno app's entry module, then serves its Deno.serve handler and Deno.cron jobs.",
		exportsDefault ? `import app from ${JSON.stringify(entry)};` : `import ${JSON.stringify(entry)};`,
		'import { workerFor } from "./deno.ts";',
		...(usesKv ? ['export { DenoKvStore } from "./kv.ts";'] : []),
		"",
		`export default workerFor(${exportsDefault ? "app" : ""});`,
		"",
	].join("\n");
}

// `base` with each line of `lines` that it lacks.
function withLines(base: string, lines: readonly string[]): string {
	const present = new Set(base.split(/\r?\n/).map((line) => line.trim()));
	const missing = lines.filter((line) => !present.has(line));
	if (missing.length === 0) return base;
	return `${base}${base === "" || base.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`;
}

async function loadParser(): Promise<typeof parseSync> {
	// Loaded here, not at startup: no other command depends on oxc-parser's native binding.
	try {
		return (await import("oxc-parser")).parseSync;
	} catch (error) {
		throw new ExpectedFailure(`orange migrate deno could not load oxc-parser, which it parses the app with: ${error instanceof Error ? error.message : String(error)}. Reinstall open-orange on this machine.`);
	}
}

interface Plan {
	// Each file to write, by its path in the output.
	files: Map<string, string | Uint8Array>;
	items: DenoMigrationItem[];
}

async function planMigration(sourceRoot: string, outputRoot: string, entryOption: string | undefined): Promise<Plan> {
	const { config, path: configPath } = await readDenoConfig(sourceRoot);
	const entry = await findEntry(sourceRoot, config, entryOption);
	let importEntries: Record<string, string> = {};
	let importMapDirectory = sourceRoot;
	if (typeof config.importMap === "string") {
		const importMapPath = resolve(sourceRoot, config.importMap);
		const text = await readFile(importMapPath, "utf8").catch(() => {
			throw new ExpectedFailure(`deno.json "importMap" names ${importMapPath}, which does not exist.`);
		});
		const importMap = parseJsonc(text, importMapPath);
		importMapDirectory = dirname(importMapPath);
		if (isRecord(importMap) && isRecord(importMap.imports)) importEntries = importMap.imports as Record<string, string>;
	}
	if (isRecord(config.imports)) importEntries = { ...importEntries, ...(config.imports as Record<string, string>) };
	// Local paths in the map resolve to the copies in the output.
	const importMap: ImportMap = { directory: join(outputRoot, relative(sourceRoot, importMapDirectory)), entries: importEntries };
	const configFile = configPath === undefined ? "deno.json" : basename(configPath);
	const lockText = await readFile(join(sourceRoot, "deno.lock"), "utf8").catch(() => undefined);
	const locked = lockText === undefined ? new Map<string, string>() : lockedVersions(parseJsonc(lockText, join(sourceRoot, "deno.lock")));
	const packageText = await readFile(join(sourceRoot, "package.json"), "utf8").catch(() => undefined);
	const existingPackage = packageText === undefined ? {} : parseJsonc(packageText, join(sourceRoot, "package.json"));
	if (!isRecord(existingPackage)) throw new ExpectedFailure(`${join(sourceRoot, "package.json")} is not a JSON object.`);

	const compilerOptions = isRecord(config.compilerOptions) ? config.compilerOptions : {};
	const jsxOptions = Object.fromEntries(Object.entries(compilerOptions).filter(([key]) => ["jsx", "jsxFactory", "jsxFragmentFactory", "jsxImportSource"].includes(key)));
	// Deno's "precompile" is its own transform. The output it renders is that of react-jsx.
	if (jsxOptions.jsx === "precompile") jsxOptions.jsx = "react-jsx";
	const jsxSource = typeof jsxOptions.jsxImportSource === "string" ? jsxOptions.jsxImportSource : undefined;

	const parse = await loadParser();
	const copies = new Map<string, Uint8Array>();
	const parsed: ParsedFile[] = [];
	for (const path of await listFiles(sourceRoot)) {
		const relativePath = toPosix(relative(sourceRoot, path));
		if (!scriptExtensions.has(extname(path)) || path.endsWith(".d.ts")) {
			copies.set(relativePath, await readFile(path));
			continue;
		}
		const text = await readFile(path, "utf8");
		const bom = text.startsWith("﻿");
		const source = bom ? text.slice(1) : text;
		const result = parse(path, source, { sourceType: "module" });
		const error = result.errors[0];
		if (error !== undefined) {
			const at = error.labels?.[0] === undefined ? undefined : position(lineStarts(source), error.labels[0].start);
			throw new ExpectedFailure(`Couldn't parse ${relativePath}${at === undefined ? "" : `:${at.line}:${at.column}`}: ${error.message}. Nothing was written.`);
		}
		parsed.push({ bom, path, program: result.program as unknown as Node, source });
	}
	if (!parsed.some((file) => file.path === entry)) throw new ExpectedFailure(`The entry module ${entry} is not a JavaScript or TypeScript file the app ships.`);

	const state: MigrationState = {
		crons: [],
		dependencies: resolveDependencies(packageUses(parsed, importMap, jsxSource === undefined ? [] : [jsxSource]), locked),
		envNames: new Set(),
		hasServe: false,
		items: [],
		usesJsr: false,
		usesKv: false,
	};
	const files = new Map<string, string | Uint8Array>();
	const kvNames = new Set(parsed.flatMap((file) => [...kvVariableNames(file.program)]));
	let entryExportsDefault = false;
	for (const file of parsed) {
		const migrated = migrateModule(file, sourceRoot, outputRoot, file.path === entry, importMap, kvNames, state);
		if (file.path === entry) entryExportsDefault = migrated.exportsDefault;
		files.set(toPosix(relative(sourceRoot, file.path)), migrated.text);
	}
	if (jsxSource !== undefined) {
		const source = parseSpecifier(applyImportMap(jsxSource, importMap).resolved);
		if (source !== undefined) {
			jsxOptions.jsxImportSource = `${packageName(state.dependencies, source)}${source.subpath}`;
			if (source.kind === "jsr") state.usesJsr = true;
		}
	}
	const entryFile = toPosix(relative(sourceRoot, entry));
	if (!state.hasServe && !entryExportsDefault) {
		state.items.push({
			api: "fetch handler",
			column: 1,
			file: entryFile,
			line: 1,
			note: "Found no Deno.serve() call and no default export, so the Worker answers 500. Frameworks that call Deno.serve themselves, such as Fresh and Oak's app.listen(), need Deno.serve(app.handler) or similar.",
			status: "manual",
		});
	}
	if (isRecord(config.tasks) && Object.keys(config.tasks).length > 0) {
		state.items.push({ api: "tasks", column: 1, file: configFile, line: 1, note: `deno.json tasks (${Object.keys(config.tasks).join(", ")}) did not move. package.json has wrangler dev and deploy scripts.`, status: "manual" });
	}
	for (const key of Object.keys(config).filter((key) => !handledConfigKeys.has(key))) {
		state.items.push({ api: key, column: 1, file: configFile, line: 1, note: `deno.json "${key}" did not move.`, status: "manual" });
	}

	const generated = new Map<string, string>();
	// The vendored Deno namespace and KV store.
	for (const name of ["deno.ts", "kv.ts"]) generated.set(`deno-compat/${name}`, await readFile(join(vendoredFiles, name), "utf8"));
	generated.set("deno-compat/worker.ts", renderWorkerEntry(relativeImport(join(outputRoot, "deno-compat", "worker.ts"), join(outputRoot, entryFile)), entryExportsDefault, state.usesKv));

	const crons = [...new Set(state.crons)];
	const wrangler = {
		$schema: "node_modules/wrangler/config-schema.json",
		name: workerName(config, sourceRoot),
		main: "./deno-compat/worker.ts",
		compatibility_date: SUPPORTED_COMPATIBILITY_DATE,
		compatibility_flags: ["nodejs_compat"],
		...(crons.length === 0 ? {} : { triggers: { crons } }),
		...(state.usesKv
			? {
					durable_objects: { bindings: [{ class_name: "DenoKvStore", name: "DENO_KV" }] },
					migrations: [{ new_sqlite_classes: ["DenoKvStore"], tag: "deno-kv" }],
				}
			: {}),
	};
	generated.set("wrangler.jsonc", `${generatedHeader}\n${JSON.stringify(wrangler, null, "\t")}\n`);

	const dependencies = { ...Object.fromEntries([...state.dependencies.manifest].sort(([a], [b]) => a.localeCompare(b))), ...(isRecord(existingPackage.dependencies) ? existingPackage.dependencies : {}) };
	const packageJson = {
		...existingPackage,
		name: typeof existingPackage.name === "string" ? existingPackage.name : workerName(config, sourceRoot),
		private: true,
		type: "module",
		scripts: { ...(isRecord(existingPackage.scripts) ? existingPackage.scripts : {}), deploy: "wrangler deploy", dev: "wrangler dev" },
		...(Object.keys(dependencies).length === 0 ? {} : { dependencies }),
		devDependencies: { ...(isRecord(existingPackage.devDependencies) ? existingPackage.devDependencies : {}), wrangler: "^4" },
	};
	generated.set("package.json", `${JSON.stringify(packageJson, null, "\t")}\n`);
	if (state.envNames.size > 0) generated.set(".dev.vars.example", `${[...state.envNames].sort().map((name) => `${name}=`).join("\n")}\n`);
	if (Object.keys(jsxOptions).length > 0 && !copies.has("tsconfig.json")) generated.set("tsconfig.json", `${JSON.stringify({ compilerOptions: jsxOptions }, null, "\t")}\n`);
	// The app's own .gitignore and .npmrc keep their lines.
	const copiedText = (path: string) => (copies.has(path) ? new TextDecoder().decode(copies.get(path)) : "");
	generated.set(".gitignore", withLines(copiedText(".gitignore"), gitignoreLines));
	if (state.usesJsr) {
		const npmrc = copiedText(".npmrc");
		generated.set(".npmrc", /^@jsr:registry=/m.test(npmrc) ? npmrc : withLines(npmrc, [jsrRegistry]));
	}

	for (const [path, content] of copies) {
		if (!generated.has(path)) {
			files.set(path, content);
		} else if (path !== ".gitignore" && path !== ".npmrc" && path !== "package.json") {
			state.items.push({ api: path, column: 1, file: path, line: 1, note: `The app's ${path} was not copied: this command writes that file. Move what it needs into the written one.`, status: "manual" });
		}
	}
	for (const [path, text] of generated) files.set(path, text);
	return { files, items: state.items };
}

// The real path of `path`, which need not exist: that of its nearest existing ancestor, with the rest.
async function realPathOf(path: string): Promise<string> {
	const rest: string[] = [];
	for (let existing = path; ; existing = dirname(existing)) {
		const real = await realpath(existing).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
			throw error;
		});
		if (real !== undefined) return join(real, ...rest.reverse());
		if (dirname(existing) === existing) return path;
		rest.push(basename(existing));
	}
}

// The path as one shell word.
function shellQuote(path: string): string {
	return /^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;
}

export async function runMigrateDeno(args: readonly string[], io: MigrateCommandIo): Promise<number> {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		args: [...args],
		options: {
			"dry-run": { type: "boolean" },
			entry: { type: "string" },
			force: { type: "boolean" },
			json: { type: "boolean" },
			out: { type: "string" },
		},
		strict: true,
	});
	if (positionals.length > 1) {
		throw Object.assign(new Error(`orange migrate deno takes one directory, not ${positionals.length}.`), { code: "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL" });
	}
	const sourceRoot = resolve(positionals[0] ?? ".");
	if (!(await stat(sourceRoot).then((info) => info.isDirectory(), () => false))) throw new ExpectedFailure(`${sourceRoot} is not a directory.`);
	const outputRoot = resolve(values.out ?? `${sourceRoot}-worker`);
	// Symlinks can put a path that looks outside the app inside it, so the real paths count too.
	const [realSource, realOutput] = [await realpath(sourceRoot), await realPathOf(outputRoot)];
	if (outputRoot === sourceRoot || realOutput === realSource) throw new ExpectedFailure("--out must differ from the Deno app's directory, so the app does not change.");
	if (isInside(sourceRoot, outputRoot) || isInside(realSource, realOutput)) throw new ExpectedFailure(`--out ${outputRoot} is inside the Deno app's directory. Pass a directory outside it, such as ${sourceRoot}-worker.`);
	const dryRun = values["dry-run"] === true;
	const plan = await planMigration(sourceRoot, outputRoot, values.entry);
	const { removed } = await writeMigrationOutput(outputRoot, plan.files, { dryRun, force: values.force === true });

	const written = [...plan.files.keys()].sort();
	const manual = plan.items.filter((item) => item.status === "manual");
	if (values.json === true) {
		io.log(JSON.stringify({ dryRun, files: written, items: plan.items, out: outputRoot, removed, source: sourceRoot }, null, 2));
		return 0;
	}
	const theme = createTheme(process.stdout);
	const shownOut = relative(process.cwd(), outputRoot) || ".";
	const location = (item: DenoMigrationItem) => `${item.file}:${item.line}`;
	io.log(`${theme.fg("green", "✓")} ${dryRun ? "Dry run: would write" : "Wrote"} a Workers project to ${shownOut} (${written.length} files).${dryRun ? " Nothing changed." : ""}`);
	if (removed.length > 0) io.log(`${theme.fg("green", "✓")} ${dryRun ? "Would remove" : "Removed"} ${removed.join(", ")}, which no longer ${removed.length === 1 ? "comes" : "come"} from the app.`);
	for (const item of plan.items.filter((entry) => entry.status === "migrated")) {
		io.log(`  ${theme.fg("green", "✓")} ${location(item)} ${item.api}: ${item.note}`);
	}
	if (manual.length > 0) {
		io.log("");
		io.log(`${theme.fg("yellow", "!")} ${manual.length} ${manual.length === 1 ? "item needs" : "items need"} a change by hand:`);
		for (const item of manual) io.log(`  [ ] ${location(item)} ${item.api}: ${item.note}`);
	}
	if (!dryRun) {
		io.log("");
		io.log("Run it:");
		io.log(`  cd ${shellQuote(shownOut)}`);
		io.log("  pnpm install");
		io.log("  orange dev");
	}
	return 0;
}
