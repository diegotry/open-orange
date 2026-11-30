import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, relative, resolve } from "node:path";

import { findLink } from "./rivet-account.js";

// Which agent configuration files name the Rivet MCP. It only reads files, never runs an agent
// CLI, and never prints what a file contains, so `orange doctor` and `orange dev` stay fast.
// `orange mcp` uses it to skip agents that already have the server.

// The hosted Rivet MCP server. It gives a coding agent Rivet's tools and docs.
const rivetMcpUrl = "https://mcp.rivet.dev/mcp";

export type AgentId = "claude-code" | "codex" | "cursor" | "vscode";

const codexHome = (home: string): string => process.env.CODEX_HOME || join(home, ".codex");

// As `orange deploy` picks its cluster: the flag, then RIVET_CLUSTER, then the linked cluster.
export function resolveCluster(flag: string | undefined): string | undefined {
	if (flag !== undefined && flag.length > 0) return flag;
	const fromEnvironment = process.env.RIVET_CLUSTER?.trim();
	if (fromEnvironment !== undefined && fromEnvironment.length > 0) return fromEnvironment;
	try {
		return findLink()?.cluster;
	} catch {
		// A broken link file is `orange deploy`'s error to report, not a hint's.
		return undefined;
	}
}

// One server entry of an agent configuration.
interface McpServerEntry {
	name: string;
	// The `url`, and the `args` of a command such as `npx mcp-remote <url>`.
	urls: string[];
	disabled: boolean;
}

const rivetMcpHost = "mcp.rivet.dev";

function tryRead<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch {
		return undefined;
	}
}

export const lstatOrUndefined = (path: string): ReturnType<typeof lstatSync> | undefined => tryRead(() => lstatSync(path));

// The file's text. Undefined when it is missing; it throws when it cannot read it.
export function readIfThere(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error: unknown) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

// The Rivet MCP URL of `entry`. Undefined when the entry is disabled or names another server.
function rivetMcpEntryUrl(entry: McpServerEntry, disabledNames: ReadonlySet<string> = new Set()): URL | undefined {
	if (entry.disabled || disabledNames.has(entry.name)) return undefined;
	for (const url of entry.urls) {
		try {
			const parsed = new URL(url);
			if (parsed.hostname === rivetMcpHost) return parsed;
		} catch {
			// Not a URL, such as the `-y` of `npx -y mcp-remote <url>`.
		}
	}
	return undefined;
}

// The file's text. Undefined when it is missing or unreadable.
export const readText = (path: string): string | undefined => tryRead(() => readIfThere(path));

// JSON with `//` and `/* */` comments and trailing commas, as VS Code and Cursor accept it.
// Undefined when the text is not valid.
export function parseJsonc(text: string): unknown {
	let json = "";
	for (let index = 0; index < text.length; ) {
		const char = text[index] ?? "";
		if (char === '"') {
			let end = index + 1;
			while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
			json += text.slice(index, end + 1);
			index = end + 1;
		} else if (text.startsWith("//", index)) {
			const end = text.indexOf("\n", index);
			index = end === -1 ? text.length : end;
		} else if (text.startsWith("/*", index)) {
			const end = text.indexOf("*/", index + 2);
			index = end === -1 ? text.length : end + 2;
		} else {
			json += char;
			index += 1;
		}
	}
	try {
		return JSON.parse(json.replace(/,(\s*[}\]])/g, "$1"));
	} catch {
		return undefined;
	}
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

// The entries of an `mcpServers` (Claude Code, Cursor) or `servers` (VS Code) object.
function jsonServers(servers: unknown): McpServerEntry[] {
	if (!isRecord(servers)) return [];
	return Object.entries(servers).flatMap(([name, entry]): McpServerEntry[] => {
		if (!isRecord(entry)) return [];
		return [{ disabled: entry.disabled === true || entry.enabled === false, name, urls: [...strings([entry.url, entry.serverUrl]), ...strings(entry.args)] }];
	});
}

function jsonFileServers(path: string): McpServerEntry[] {
	const text = readText(path);
	const config = text === undefined ? undefined : parseJsonc(text);
	return isRecord(config) ? [...jsonServers(config.mcpServers), ...jsonServers(config.servers)] : [];
}

// The quoted strings of a TOML value, such as `"https://..."` or `["mcp-remote", "https://..."]`.
function tomlStrings(value: string): string[] {
	return [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((match) => match[1] ?? match[2] ?? "");
}

// A TOML line without its `#` comment. A `#` inside a string stays.
function withoutTomlComment(line: string): string {
	let quote: string | undefined;
	for (let index = 0; index < line.length; index += 1) {
		const char = line[index];
		if (quote === undefined && char === "#") return line.slice(0, index);
		if (char === '"' || char === "'") quote = quote === char ? undefined : (quote ?? char);
	}
	return line;
}

// The `[mcp_servers.<name>]` tables of a Codex `config.toml`, and the inline tables under
// `[mcp_servers]`. It reads only `url`, `args`, and `enabled`.
function codexServers(path: string): McpServerEntry[] {
	const text = readText(path);
	if (text === undefined) return [];
	const servers: McpServerEntry[] = [];
	let current: McpServerEntry | undefined;
	let inServersTable = false;
	for (const raw of text.split("\n")) {
		const line = withoutTomlComment(raw).trim();
		if (line.startsWith("[")) {
			const table = /^\[\s*mcp_servers\.(?:"([^"]+)"|'([^']+)'|([\w-]+))\s*\]$/.exec(line);
			const name = table?.[1] ?? table?.[2] ?? table?.[3];
			current = name === undefined ? undefined : { disabled: false, name, urls: [] };
			if (current !== undefined) servers.push(current);
			inServersTable = /^\[\s*mcp_servers\s*\]$/.test(line);
			continue;
		}
		const pair = /^("[^"]+"|'[^']+'|[\w-]+)\s*=\s*(.*)$/.exec(line);
		if (pair === null) continue;
		const key = (pair[1] ?? "").replace(/^["']|["']$/g, "");
		const value = pair[2] ?? "";
		if (current !== undefined) {
			if (key === "url" || key === "args") current.urls.push(...tomlStrings(value));
			if (key === "enabled") current.disabled = value.trim() === "false";
		} else if (inServersTable && value.trim().startsWith("{")) {
			servers.push({
				disabled: /\benabled\s*=\s*false\b/.test(value),
				name: key,
				urls: [...value.matchAll(/\b(?:url|args)\s*=\s*(\[[^\]]*\]|"[^"]*"|'[^']*')/g)].flatMap((match) => tomlStrings(match[1] ?? "")),
			});
		}
	}
	return servers;
}

// What Claude Code keeps in `.claude.json`, under CLAUDE_CONFIG_DIR or in the home directory: the
// user servers, and the local servers and disabled server names of each project. Only the projects
// at `directories` count.
interface ClaudeUserConfig {
	servers: McpServerEntry[];
	// Names that `/mcp` disabled. They apply to every server of the project.
	disabled: Set<string>;
	// Names of `.mcp.json` servers that the user rejected.
	rejectedProjectServers: Set<string>;
}

function readClaudeUserConfig(path: string, directories: readonly string[]): ClaudeUserConfig {
	const text = readText(path);
	const config = text === undefined ? undefined : parseJsonc(text);
	const root = isRecord(config) ? config : {};
	const projects = isRecord(root.projects) ? root.projects : {};
	const entries = directories.flatMap((directory) => {
		const project = projects[directory];
		return isRecord(project) ? [project] : [];
	});
	return {
		disabled: new Set(entries.flatMap((project) => strings(project.disabledMcpServers))),
		rejectedProjectServers: new Set(entries.flatMap((project) => strings(project.disabledMcpjsonServers))),
		servers: [...jsonServers(root.mcpServers), ...entries.flatMap((project) => jsonServers(project.mcpServers))],
	};
}

// The VS Code user `mcp.json`, which `code --add-mcp` writes, in the user data folder that VS Code
// picks: VSCODE_PORTABLE, then VSCODE_APPDATA, then the platform's application data folder.
// Undefined when Orange cannot tell, as VS Code fails then too.
// Mirrors https://github.com/microsoft/vscode/blob/7e5bfda623f0d209dde4a5525ebb6e6770561fa2/src/vs/platform/environment/node/userDataPath.ts#L19-L102
export function vsCodeUserMcpPath(home: string): string | undefined {
	const { env } = process;
	const product = env.VSCODE_DEV ? "code-oss-dev" : "Code";
	let userData: string | undefined;
	if (env.VSCODE_PORTABLE) userData = join(env.VSCODE_PORTABLE, "user-data");
	else if (env.VSCODE_APPDATA) userData = join(env.VSCODE_APPDATA, product);
	else if (process.platform === "darwin") userData = join(home, "Library", "Application Support", product);
	else if (process.platform === "linux") userData = join(env.XDG_CONFIG_HOME || join(home, ".config"), product);
	else if (process.platform === "win32") {
		const appData = env.APPDATA || (env.USERPROFILE === undefined ? undefined : join(env.USERPROFILE, "AppData", "Roaming"));
		userData = appData === undefined ? undefined : join(appData, product);
	}
	return userData === undefined ? undefined : join(resolve(env.VSCODE_CWD || process.cwd(), userData), "User", "mcp.json");
}

// `directory` and each of its parent folders.
function withParents(directory: string): string[] {
	const directories: string[] = [];
	for (let current = directory; current !== parse(current).root; current = dirname(current)) directories.push(current);
	return directories;
}

// `path` as Orange shows it: relative inside the project, with the home directory as `~`.
export function shownPath(path: string, projectRoot?: string): string {
	if (projectRoot !== undefined && path.startsWith(`${projectRoot}/`)) return relative(projectRoot, path);
	const home = homedir();
	return path.startsWith(`${home}/`) ? `~/${relative(home, path)}` : path;
}

// A Rivet MCP server that an agent configuration file names.
export interface FoundServer {
	agent: AgentId;
	file: string;
	// The file, with the home directory shown as `~`.
	path: string;
	name: string;
	// The cluster that the server URL pins. Undefined when it pins none.
	cluster?: string;
}

/**
 * Finds each agent configuration that names the Rivet MCP for `projectRoot`: the project files of
 * Claude Code, Cursor, VS Code, and Codex in it and its parent folders, as Claude Code reads
 * `.mcp.json`, then each agent's user file. A server counts only when its URL host is
 * `mcp.rivet.dev` and it is not disabled. It only reads files, so `orange doctor` and `orange dev`
 * stay fast. It never runs an agent CLI and never prints what a file contains.
 */
export function findRivetMcpServers(projectRoot: string): FoundServer[] {
	const home = homedir();
	const directories = withParents(projectRoot);
	const claudePath = join(process.env.CLAUDE_CONFIG_DIR || home, ".claude.json");
	const claude = readClaudeUserConfig(claudePath, directories);
	const notProjectServer = new Set([...claude.disabled, ...claude.rejectedProjectServers]);
	const found: FoundServer[] = [];
	const add = (agent: AgentId, file: string, servers: McpServerEntry[], disabled?: ReadonlySet<string>): void => {
		// A project folder can be the home directory, so a user file can come up twice.
		if (found.some((server) => server.file === file)) return;
		for (const entry of servers) {
			const url = rivetMcpEntryUrl(entry, disabled);
			if (url === undefined) continue;
			const cluster = url.searchParams.get("cluster") ?? "";
			found.push({ agent, file, name: entry.name, path: shownPath(file), ...(cluster === "" ? {} : { cluster }) });
			return;
		}
	};
	for (const directory of directories) {
		const file = (...parts: string[]): string => join(directory, ...parts);
		add("claude-code", file(".mcp.json"), jsonFileServers(file(".mcp.json")), notProjectServer);
		add("cursor", file(".cursor", "mcp.json"), jsonFileServers(file(".cursor", "mcp.json")));
		add("vscode", file(".vscode", "mcp.json"), jsonFileServers(file(".vscode", "mcp.json")));
		add("codex", file(".codex", "config.toml"), codexServers(file(".codex", "config.toml")));
	}
	add("claude-code", claudePath, claude.servers, claude.disabled);
	add("cursor", join(home, ".cursor", "mcp.json"), jsonFileServers(join(home, ".cursor", "mcp.json")));
	const vsCode = vsCodeUserMcpPath(home);
	if (vsCode !== undefined) add("vscode", vsCode, jsonFileServers(vsCode));
	add("codex", join(codexHome(home), "config.toml"), codexServers(join(codexHome(home), "config.toml")));
	return found;
}

// The server URL, pinned to `cluster` when one is known.
export function pinnedUrl(cluster: string | undefined): string {
	return cluster === undefined ? rivetMcpUrl : `${rivetMcpUrl}?cluster=${encodeURIComponent(cluster)}`;
}

// What `orange doctor` and `orange dev` report.
export interface RivetMcpStatus {
	url: string;
	cluster?: string;
	// Whether an agent configuration names the Rivet MCP.
	configured: boolean;
}

export function rivetMcpStatus(projectRoot: string, cluster?: string): RivetMcpStatus {
	const pinned = resolveCluster(cluster);
	return { ...(pinned === undefined ? {} : { cluster: pinned }), configured: findRivetMcpServers(projectRoot).length > 0, url: pinnedUrl(pinned) };
}

