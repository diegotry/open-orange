import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rm, rmdir } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

import { ExpectedFailure } from "../cli/issue-report.js";

// How `orange migrate deno` writes into --out. It records what it wrote, with a hash of each file, in
// the manifest, so a later run knows which files are its own. It never writes through a symlink,
// never replaces a file it did not write, and replaces a file it wrote only if that file is unchanged,
// or with --force.

export const manifestPath = ".open-orange/migrate-deno.json";

interface Manifest {
	files: Record<string, string>;
}

export interface OutputChanges {
	removed: string[];
}

function hash(content: string | Uint8Array): string {
	return createHash("sha256").update(content).digest("hex");
}

function list(paths: Iterable<string>): string {
	return [...new Set(paths)]
		.sort()
		.map((path) => `  ${path}`)
		.join("\n");
}

// A path below the output root in the form this command writes: relative, with "/" between
// names, and no empty, "." or ".." name. Anything else in a manifest could point outside --out.
function isOutputPath(path: string): boolean {
	return path !== "" && !path.includes("\\") && !path.startsWith("/") && !/^[a-z]:/i.test(path) && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

async function readManifest(outputRoot: string): Promise<Manifest | undefined> {
	const text = await readFile(join(outputRoot, manifestPath), "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (text === undefined) return undefined;
	let manifest: unknown;
	try {
		manifest = JSON.parse(text);
	} catch {}
	const files = typeof manifest === "object" && manifest !== null ? (manifest as { files?: unknown }).files : undefined;
	if (typeof files === "object" && files !== null && Object.entries(files).every(([path, hash]) => isOutputPath(path) && typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash))) {
		return { files: files as Record<string, string> };
	}
	throw new ExpectedFailure(`${join(outputRoot, manifestPath)} is not a manifest that orange migrate deno wrote, so it wrote nothing and deleted nothing. Delete it, or pass a new directory with --out.`);
}

async function lstatOrMissing(path: string) {
	return lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
}

// What stands in the way of writing `path`: the first symlink on the way from outputRoot, or the
// first name before the last that is not a folder.
async function obstacle(outputRoot: string, path: string): Promise<{ kind: "not a folder" | "symlink"; path: string } | undefined> {
	const parts = path.split("/");
	let current = outputRoot;
	for (const [index, part] of parts.entries()) {
		current = join(current, part);
		const info = await lstatOrMissing(current);
		if (info === undefined) return undefined;
		const shown = parts.slice(0, index + 1).join("/");
		if (info.isSymbolicLink()) return { kind: "symlink", path: shown };
		if (index < parts.length - 1 && !info.isDirectory()) return { kind: "not a folder", path: shown };
	}
	return undefined;
}

// The file's content, `undefined` when it does not exist, or `null` when something other than a file is there.
async function currentContent(path: string): Promise<Buffer | null | undefined> {
	const info = await lstatOrMissing(path);
	if (info === undefined) return undefined;
	return info.isFile() ? readFile(path) : null;
}

async function writeNoFollow(path: string, content: string | Uint8Array): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o644);
	try {
		await handle.writeFile(content);
	} finally {
		await handle.close();
	}
}

// Removes the empty folders that a deleted file leaves, up to outputRoot.
async function removeEmptyParents(outputRoot: string, path: string): Promise<void> {
	for (let directory = dirname(path); directory !== outputRoot && directory.startsWith(outputRoot + sep); directory = dirname(directory)) {
		if ((await readdir(directory).catch(() => ["unknown"])).length > 0) return;
		await rmdir(directory).catch(() => {});
	}
}

/** Checks that `files` (paths relative to outputRoot) can be written, then writes them unless `dryRun`. */
export async function writeMigrationOutput(outputRoot: string, files: ReadonlyMap<string, string | Uint8Array>, options: { dryRun: boolean; force: boolean }): Promise<OutputChanges> {
	if ((await lstatOrMissing(outputRoot))?.isSymbolicLink()) {
		throw new ExpectedFailure(`--out ${outputRoot} is a symlink, so it wrote nothing. orange migrate deno never writes through a symlink: pass the directory itself.`);
	}
	const outputEntries = await readdir(outputRoot).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		if (error.code === "ENOTDIR") throw new ExpectedFailure(`--out ${outputRoot} is not a directory.`);
		throw error;
	});
	const manifest = await readManifest(outputRoot);
	if (manifest === undefined && outputEntries.length > 0) {
		throw new ExpectedFailure(`${outputRoot} holds files that orange migrate deno did not write, so it wrote nothing. Pass an empty or new directory with --out.`);
	}
	const previous = manifest?.files ?? {};
	const stale = Object.keys(previous).filter((path) => !files.has(path));

	const symlinks: string[] = [];
	const foreign: string[] = [];
	const changed: string[] = [];
	const unchangedStale: string[] = [];
	// Every path is checked before anything is written, so a refused run changes nothing. A stale
	// path below something that is not a folder is gone already.
	const blocked = new Set<string>();
	for (const path of [...files.keys(), ...stale, manifestPath]) {
		const found = await obstacle(outputRoot, path);
		if (found === undefined) continue;
		blocked.add(path);
		if (found.kind === "symlink") symlinks.push(found.path);
		else if (files.has(path) || path === manifestPath) foreign.push(found.path);
	}
	if (symlinks.length > 0) {
		throw new ExpectedFailure(`These paths in ${outputRoot} are symlinks, so it wrote nothing. orange migrate deno never writes through a symlink:\n${list(symlinks)}\nReplace each with a folder or file.`);
	}
	for (const [path, content] of files) {
		if (blocked.has(path)) continue;
		const current = await currentContent(join(outputRoot, path));
		if (current === undefined) continue;
		const currentHash = current === null ? undefined : hash(current);
		if (currentHash === hash(content)) continue;
		if (previous[path] === undefined || currentHash === undefined) foreign.push(path);
		else if (currentHash !== previous[path]) changed.push(path);
	}
	for (const path of stale) {
		if (blocked.has(path)) continue;
		const current = await currentContent(join(outputRoot, path));
		if (current === undefined) continue;
		if (current !== null && hash(current) === previous[path]) unchangedStale.push(path);
		else changed.push(path);
	}
	if (foreign.length > 0) {
		throw new ExpectedFailure(`orange migrate deno did not write these files in ${outputRoot}, and it needs their paths for the app's files, so it wrote nothing:\n${list(foreign)}\nMove or delete them, then run it again.`);
	}
	if (changed.length > 0 && !options.force) {
		throw new ExpectedFailure(`These files in ${outputRoot} changed since orange migrate deno wrote them, so it wrote nothing:\n${list(changed)}\nMake the change in the Deno app and run it again, or pass --force to overwrite them.`);
	}

	const removed = [...unchangedStale, ...changed.filter((path) => !files.has(path))].sort();
	if (options.dryRun) return { removed };
	for (const [path, content] of files) await writeNoFollow(join(outputRoot, path), content);
	for (const path of removed) {
		await rm(join(outputRoot, path), { force: true });
		await removeEmptyParents(outputRoot, join(outputRoot, path));
	}
	const written: Manifest = { files: Object.fromEntries([...files].map(([path, content]) => [path, hash(content)]).sort(([a], [b]) => (a ?? "").localeCompare(b ?? ""))) };
	await writeNoFollow(join(outputRoot, manifestPath), `${JSON.stringify(written, null, "\t")}\n`);
	return { removed };
}
