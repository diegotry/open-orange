import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, parse } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

import { exitWithOutcome } from "../cli/issue-report.js";
import { createTheme, type Theme } from "../cli/theme.js";
import {
	type AgentId,
	type FoundServer,
	findRivetMcpServers,
	isRecord,
	lstatOrUndefined,
	parseJsonc,
	pinnedUrl,
	readIfThere,
	readText,
	resolveCluster,
	shownPath,
	vsCodeUserMcpPath,
} from "./mcp-config.js";

interface Agent {
	id: AgentId;
	name: string;
	// The agent CLI that Orange looks for on PATH and runs.
	cli: string;
	// The arguments that add the server. Cursor has no add command, so Orange adds it to `file`.
	add?(url: string): string[];
	file?: string;
	// Asks the agent whether it has a server named rivet in any scope: exit 0 when it has one, and
	// output that matches `notFound` when it has none.
	lookup?: { args: string[]; notFound: RegExp };
	// VS Code has no lookup, and `code --add-mcp` replaces a server of the same name, so Orange
	// reads the user file that it writes.
	userFile?(home: string): string | undefined;
	// `codex mcp add` saves the server, then starts a browser sign-in when the server supports OAuth
	// and waits for it, after it prints `signInStarted`. `login` signs in later.
	// https://github.com/openai/codex/blob/main/codex-rs/cli/src/mcp_cmd.rs (run_add, run_get)
	signInStarted?: RegExp;
	login?: string[];
}

// In the order `orange mcp` lists them.
const agents: readonly Agent[] = [
	{
		add: (url) => ["mcp", "add", "--transport", "http", "rivet", url],
		cli: "claude",
		id: "claude-code",
		// `claude mcp get` prints `No MCP server found with name: "rivet". ...` and fails when no scope has it.
		lookup: { args: ["mcp", "get", "rivet"], notFound: /No MCP server found with name/ },
		name: "Claude Code",
	},
	{
		add: (url) => ["mcp", "add", "rivet", "--url", url],
		cli: "codex",
		id: "codex",
		login: ["mcp", "login", "rivet"],
		lookup: { args: ["mcp", "get", "rivet", "--json"], notFound: /No MCP server named 'rivet' found/ },
		name: "Codex",
		signInStarted: /Starting OAuth flow/,
	},
	{ cli: "cursor", file: ".cursor/mcp.json", id: "cursor", name: "Cursor" },
	{
		add: (url) => ["--add-mcp", JSON.stringify({ name: "rivet", type: "http", url })],
		cli: "code",
		id: "vscode",
		name: "VS Code",
		userFile: (home) => vsCodeUserMcpPath(home),
	},
];

// A command as the user's shell reads it: POSIX single quotes, or Windows command-line quotes
// that cmd.exe passes on and the program's argument parser reads back.
function quoteWord(word: string): string {
	if (process.platform === "win32") {
		return /^[\w@%+=:,./\\-]+$/.test(word) ? word : `"${word.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
	}
	return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

const commandText = (argv: readonly string[]): string => argv.map(quoteWord).join(" ");

// Node runs a Windows batch launcher, such as `code.cmd`, only through a shell, which reparses the
// JSON and URL arguments. The user runs those commands instead.
function isBatchLauncher(cli: string): boolean {
	return process.platform === "win32" && /\.(?:bat|cmd)$/i.test(cli);
}

// The path of `command` in a PATH folder. Undefined when no folder has it as an executable file.
function findOnPath(command: string): string | undefined {
	const extensions = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
	for (const directory of (process.env.PATH ?? "").split(delimiter)) {
		if (directory === "") continue;
		for (const extension of extensions) {
			const path = join(directory, `${command}${extension}`);
			try {
				if (!statSync(path).isFile()) continue;
				if (process.platform !== "win32") accessSync(path, constants.X_OK);
				return path;
			} catch {
				// Not there, or not executable.
			}
		}
	}
	return undefined;
}

interface AgentStatus {
	agent: Agent;
	configuredIn: FoundServer[];
	// The agent CLI on PATH.
	cli?: string;
	// Whether Orange can connect the agent: its CLI is on PATH, or, for Cursor, a `.cursor` folder
	// is in this project or the home directory.
	detected: boolean;
}

// What `orange mcp` works from: each agent, the URL to add, and the agents to connect, and the
// agents whose Rivet MCP pins another cluster. Orange never changes those.
interface Report {
	url: string;
	cluster?: string;
	agents: AgentStatus[];
	connect: AgentStatus[];
	otherCluster: AgentStatus[];
}

function report(projectRoot: string, cluster: string | undefined): Report {
	const home = homedir();
	const pinned = resolveCluster(cluster);
	const found = findRivetMcpServers(projectRoot);
	const statuses = agents.map((agent): AgentStatus => {
		const cli = findOnPath(agent.cli);
		const cursorFolder = agent.file !== undefined && [projectRoot, home].some((directory) => existsSync(join(directory, ".cursor")));
		return { ...(cli === undefined ? {} : { cli }), agent, configuredIn: found.filter((server) => server.agent === agent.id), detected: cli !== undefined || cursorFolder };
	});
	return {
		...(pinned === undefined ? {} : { cluster: pinned }),
		agents: statuses,
		connect: statuses.filter((status) => status.detected && status.configuredIn.length === 0),
		otherCluster: statuses.filter(({ configuredIn }) => configuredIn.length > 0 && configuredIn.every((server) => server.cluster !== undefined && server.cluster !== pinned) && pinned !== undefined),
		url: pinnedUrl(pinned),
	};
}

// What a person runs to add the server to `agent`, or the file Orange adds it to.
function installArgv(agent: Agent, url: string): string[] | undefined {
	return agent.add === undefined ? undefined : [agent.cli, ...agent.add(url)];
}

// Every client that the Rivet MCP supports, with its own setup steps.
const rivetMcpDocsUrl = "https://rivet.dev/docs/mcp/";

function reportJson(result: Report): Record<string, unknown> {
	return {
		type: "mcp",
		url: result.url,
		...(result.cluster === undefined ? {} : { cluster: result.cluster }),
		configured: result.agents.some((status) => status.configuredIn.length > 0),
		agents: result.agents.map(({ agent, cli, configuredIn, detected }) => {
			const argv = installArgv(agent, result.url);
			return {
				id: agent.id,
				name: agent.name,
				configured: configuredIn.length > 0,
				configuredIn: configuredIn.map(({ cluster, path }) => ({ path, ...(cluster === undefined ? {} : { cluster }) })),
				detected,
				...(cli === undefined ? {} : { cli }),
				install: argv === undefined ? { config: { mcpServers: { rivet: { url: result.url } } }, file: agent.file } : { command: commandText(argv) },
			};
		}),
	};
}

// The human output fits a terminal this wide.
const outputWidth = 100;
const indent = "  ";

// `argv` quoted for the shell, split between words into lines that fit the output, each but the
// last ending in the shell's line continuation, so that it still pastes as one command.
function commandLines(theme: Theme, argv: readonly string[]): string[] {
	const continuation = process.platform === "win32" ? " ^" : " \\";
	const lines: string[] = [];
	let current = "";
	for (const word of argv.map(quoteWord)) {
		const room = outputWidth - indent.length * (lines.length === 0 ? 1 : 2) - continuation.length;
		if (current !== "" && current.length + 1 + word.length > room) {
			lines.push(current);
			current = word;
		} else {
			current = current === "" ? word : `${current} ${word}`;
		}
	}
	return [...lines, current].map((line, index, all) => `${indent}${index === 0 ? "" : indent}${theme.bold(theme.fg("white", line))}${index < all.length - 1 ? continuation : ""}`);
}

// What Orange runs, or adds, to connect one agent. A command is alone on its lines, so it copies
// cleanly. A Windows batch launcher is a command for the user to run.
function installLines(theme: Theme, status: AgentStatus, url: string): string[] {
	const note = (text: string): string => `${indent}${theme.fg("muted", text)}`;
	const argv = installArgv(status.agent, url);
	if (argv === undefined) return [note(`Add a server named rivet with this URL to ${status.agent.file}:`), `${indent}${theme.bold(theme.fg("white", url))}`];
	const batch = status.cli !== undefined && isBatchLauncher(status.cli);
	return [...(batch ? [note(`Orange can't run ${basename(status.cli ?? "")}. Run this in Command Prompt:`)] : []), ...commandLines(theme, argv)];
}

function listNames(names: readonly string[]): string {
	return names.length <= 2 ? names.join(" and ") : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
}

const agentNames = (statuses: readonly AgentStatus[]): string => listNames(statuses.map((status) => status.agent.name));

function setUpLine(theme: Theme, result: Report): string | undefined {
	const configured = result.agents.filter((status) => status.configuredIn.length > 0);
	if (configured.length === 0) return undefined;
	const clusters = [...new Set(configured.flatMap((status) => status.configuredIn.flatMap((server) => server.cluster ?? [])))];
	const pin = clusters.length === 0 ? "" : theme.fg("subtle", ` · cluster ${clusters.join(", ")}`);
	return `${theme.fg("green", "✓")} ${theme.bold(theme.fg("white", `Rivet MCP is set up for ${agentNames(configured)}`))}${pin}`;
}

// Agents whose Rivet MCP pins another cluster. The configuration is the user's, so Orange only
// says what to change.
function otherClusterLines(theme: Theme, result: Report, projectRoot: string): string[] {
	if (result.otherCluster.length === 0) return [];
	const servers = result.otherCluster.flatMap((status) => status.configuredIn);
	const clusters = listNames([...new Set(servers.flatMap((server) => server.cluster ?? []))]);
	const use = result.otherCluster.length === 1 ? "uses" : "use";
	return [
		`${theme.fg("yellow", "!")} ${theme.bold(theme.fg("white", `${agentNames(result.otherCluster)} ${use} the Rivet MCP for cluster ${clusters}, not ${result.cluster}.`))}`,
		`${indent}${theme.fg("muted", `Orange leaves this unchanged. To pin ${result.cluster}, set the URL of each server below to:`)}`,
		`${indent}${theme.bold(theme.fg("white", result.url))}`,
		...servers.map((server) => `${indent}${theme.fg("muted", `${server.name} in ${shownPath(server.file, projectRoot)} (${agents.find((agent) => agent.id === server.agent)?.name}, cluster ${server.cluster})`)}`),
	];
}

// The agents Orange connects, and how, above the question or in place of it.
function connectLines(theme: Theme, result: Report, heading: string): string[] {
	return [heading, ...result.connect.flatMap((status) => installLines(theme, status, result.url))];
}

const canRun = (result: Report): boolean => result.connect.some((status) => status.cli === undefined || !isBatchLauncher(status.cli));

function noAgentLines(theme: Theme, result: Report): string[] {
	const claude = agents[0];
	const argv = claude === undefined ? undefined : installArgv(claude, result.url);
	return [
		`${theme.fg("yellow", "!")} ${theme.bold(theme.fg("white", "Rivet MCP is not set up, and Orange found no coding agent. To connect Claude Code, run:"))}`,
		...(argv === undefined ? [] : commandLines(theme, argv)),
		"",
		`  ${theme.fg("subtle", "Other agents: orange mcp --json ·")} ${theme.hyperlink("docs ↗", rivetMcpDocsUrl)}`,
	];
}


// Adds the Rivet MCP to the project file of an agent without an add command. It only ever adds a
// new server: it changes no other one, leaves a file alone that it cannot rewrite exactly, and
// never writes through a symbolic link. Returns why it did not add the server, or undefined.
async function addToProjectFile(projectRoot: string, file: string, url: string): Promise<string | undefined> {
	const path = join(projectRoot, file);
	const instead = `Add a server named rivet with the URL ${url} to it.`;
	for (const part of [dirname(path), path]) {
		if (lstatOrUndefined(part)?.isSymbolicLink() === true) return `${shownPath(part, projectRoot)} is a symbolic link, so Orange did not change it. ${instead}`;
	}
	const text = readIfThere(path);
	const server = { rivet: { url } };
	if (text === undefined) {
		await mkdir(dirname(path), { recursive: true });
		// Fails when another program created the file since Orange looked.
		await writeFile(path, `${JSON.stringify({ mcpServers: server }, null, 2)}\n`, { flag: "wx" });
		return undefined;
	}
	let config: unknown = {};
	try {
		config = text.trim() === "" ? {} : JSON.parse(text);
	} catch {
		config = undefined;
	}
	const servers = isRecord(config) ? (config.mcpServers ?? {}) : undefined;
	if (!isRecord(config) || !isRecord(servers)) return `${file} is not plain JSON, so Orange did not change it. ${instead}`;
	if ("rivet" in servers) return `${file} already has a server named rivet, so Orange did not change it.`;
	const { mode } = statSync(path);
	// A new file, readable only by the user until it has the old file's mode, in a folder that this
	// run creates next to the old file, renamed over it, so a reader never sees half a file.
	// Orange removes only that folder.
	const staging = await mkdtemp(join(dirname(path), ".orange-"));
	const temporary = join(staging, basename(path));
	try {
		await writeFile(temporary, `${JSON.stringify({ ...config, mcpServers: { ...servers, ...server } }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		await chmod(temporary, mode & 0o7777);
		if (readIfThere(path) !== text) return `${file} changed while Orange was adding the server, so Orange did not change it. Run orange mcp again.`;
		await rename(temporary, path);
	} finally {
		await rm(staging, { force: true, recursive: true });
	}
	return undefined;
}

// Stops `child` and, when it leads its own process group, every process it started.
function stopProcess(child: ChildProcess, group: boolean): void {
	if (child.pid === undefined) return;
	try {
		if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
		else process.kill(group ? -child.pid : child.pid, "SIGKILL");
	} catch {
		// It already exited.
	}
}

interface CliRun {
	code: number | null;
	// The last output, when Orange captured it.
	output: string;
	timedOut: boolean;
	error?: string;
}

// Runs an agent CLI and always returns by `deadlineMs`. With `terminal`, the CLI shares the
// terminal, so the user sees and answers a sign-in, and Ctrl-C stops only the CLI. Otherwise Orange
// captures the output in a process group of the CLI's own, and stops the group once `stopWhen`
// matches, at the deadline, or when a process the CLI left behind holds the output open.
function runCli(argv: readonly string[], options: { deadlineMs: number; terminal?: 1 | 2; stopWhen?: RegExp }): Promise<CliRun> {
	const [command = "", ...args] = argv;
	const { terminal } = options;
	const group = terminal === undefined && process.platform !== "win32";
	return new Promise((resolveRun) => {
		const child = spawn(command, args, { detached: group, stdio: terminal === undefined ? ["ignore", "pipe", "pipe"] : ["inherit", terminal, terminal] });
		const ignoreInterrupt = (): void => undefined;
		if (terminal !== undefined) process.on("SIGINT", ignoreInterrupt);
		let output = "";
		let timedOut = false;
		let settled = false;
		let grace: NodeJS.Timeout | undefined;
		const finish = (code: number | null, error?: string): void => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			clearTimeout(grace);
			if (terminal !== undefined) process.off("SIGINT", ignoreInterrupt);
			child.stdout?.destroy();
			child.stderr?.destroy();
			resolveRun({ code, output, timedOut, ...(error === undefined ? {} : { error }) });
		};
		const onOutput = (chunk: Buffer): void => {
			output = (output + chunk.toString()).slice(-16_384);
			if (options.stopWhen?.test(output) === true) stopProcess(child, group);
		};
		child.stdout?.on("data", onOutput);
		child.stderr?.on("data", onOutput);
		const deadline = setTimeout(() => {
			timedOut = true;
			stopProcess(child, group);
			finish(null);
		}, options.deadlineMs);
		child.once("error", (error) => finish(null, error.message));
		child.once("exit", (code) => {
			if (terminal !== undefined) return finish(code);
			child.once("close", () => finish(code));
			grace = setTimeout(() => {
				stopProcess(child, group);
				finish(code);
			}, 2_000);
		});
	});
}

// How long a lookup, and an add without a terminal, may run. With a terminal the user may be
// signing in, so an add gets longer.
const cliDeadlineMs = 30_000;
const terminalDeadlineMs = 5 * 60_000;

// Whether the agent has a server named rivet, from its own lookup. A reason string when Orange
// cannot tell.
async function hasRivetServer(agent: Agent, cli: string): Promise<boolean | string> {
	if (agent.lookup === undefined) return false;
	const run = await runCli([cli, ...agent.lookup.args], { deadlineMs: cliDeadlineMs });
	if (run.code === 0) return true;
	if (run.code !== null && agent.lookup.notFound.test(run.output)) return false;
	const why = run.error ?? (run.timedOut ? `it did not finish within ${cliDeadlineMs / 1000} s` : `it exited with code ${run.code}`);
	return `Orange could not check whether it has a server named rivet: ${commandText([agent.cli, ...agent.lookup.args])} failed (${why}), so Orange changed nothing.`;
}

// Whether `file`, a JSON file that the agent's add command writes, has a server named rivet. A
// reason string when Orange cannot read it.
function fileHasRivetServer(file: string): boolean | string {
	try {
		const text = readIfThere(file);
		const config = text === undefined ? {} : parseJsonc(text);
		if (isRecord(config)) return [config.servers, config.mcpServers].some((servers) => isRecord(servers) && "rivet" in servers);
	} catch {
		// Unreadable, as is a file that is not JSON.
	}
	return `Orange could not read ${shownPath(file)} to check for a server named rivet, so it changed nothing.`;
}

type Connected = { ok: boolean; line: string };

// Adds the Rivet MCP to one agent, unless the agent already has a server named rivet.
async function connectAgent(theme: Theme, status: AgentStatus, url: string, projectRoot: string, terminal: 1 | 2 | undefined): Promise<Connected> {
	const { agent, cli } = status;
	const failed = (why: string): Connected => ({ line: `${theme.fg("red", "✗")} Couldn't connect ${agent.name}: ${why}`, ok: false });
	const connected = (signIn: boolean): Connected => {
		const hint = signIn && agent.login !== undefined ? `. To sign in, run: ${commandText([agent.cli, ...agent.login])}` : "";
		return { line: `${theme.fg("green", "✓")} Connected ${agent.name} to the Rivet MCP${hint}`, ok: true };
	};
	try {
		if (agent.file !== undefined) {
			const why = await addToProjectFile(projectRoot, agent.file, url);
			return why === undefined ? connected(false) : failed(why);
		}
		const argv = installArgv(agent, url);
		if (cli === undefined || argv === undefined) return failed(`Its CLI is not on PATH.`);
		if (isBatchLauncher(cli)) return failed(`Orange can't run ${basename(cli)}. Run this in Command Prompt: ${commandText(argv)}`);
		const userFile = agent.userFile?.(homedir());
		if (agent.userFile !== undefined && userFile === undefined) {
			return failed(`Orange could not find its user data folder to check for a server named rivet, so it changed nothing. Run: ${commandText(argv)}`);
		}
		const taken = userFile === undefined ? await hasRivetServer(agent, cli) : fileHasRivetServer(userFile);
		if (typeof taken === "string") return failed(taken);
		if (taken) return failed(`It already has a server named rivet, so Orange left it unchanged. Remove or rename it, then run orange mcp again.`);
		// Only an agent that signs in shares the terminal; Orange prints the others' results itself.
		const shared = agent.login === undefined ? undefined : terminal;
		const deadlineMs = shared === undefined ? cliDeadlineMs : terminalDeadlineMs;
		const run = await runCli([cli, ...argv.slice(1)], {
			deadlineMs,
			...(shared === undefined ? {} : { terminal: shared }),
			...(agent.signInStarted === undefined ? {} : { stopWhen: agent.signInStarted }),
		});
		// Codex can print that the user signs in later and still exit 0.
		if (run.code === 0) return connected(agent.login !== undefined && /\bmcp login\b/.test(run.output));
		// A sign-in that stopped, failed, or timed out leaves the saved server.
		if ((await hasRivetServer(agent, cli)) === true) return connected(true);
		const name = parse(cli).name;
		const why = run.error ?? (run.timedOut ? `${name} did not finish within ${deadlineMs / 1000} s, so Orange stopped it.` : `${name} exited with code ${run.code}.`);
		return failed([why, ...run.output.trim().split("\n").filter((line) => line.trim() !== "").slice(-5)].join("\n  "));
	} catch (error: unknown) {
		return failed(error instanceof Error ? error.message : String(error));
	}
}

async function connectAgents(theme: Theme, result: Report, projectRoot: string, terminal: 1 | 2 | undefined): Promise<{ lines: string[]; failed: boolean }> {
	const results: Connected[] = [];
	for (const status of result.connect) results.push(await connectAgent(theme, status, result.url, projectRoot, terminal));
	const lines = results.map((item) => item.line);
	if (results.some((item) => item.ok)) lines.push(`  ${theme.fg("subtle", "Start a new agent session to load the Rivet MCP.")}`);
	return { failed: results.some((item) => !item.ok), lines };
}

// Orange asks only a person at a terminal, on the stream that shows what it asks about, and never in CI.
function canAsk(output: NodeJS.WriteStream): boolean {
	const ci = process.env.CI ?? "";
	return process.stdin.isTTY === true && output.isTTY === true && ["", "0", "false"].includes(ci.toLowerCase());
}

// Yes for an empty answer, `y`, or `yes`. "interrupt" for Ctrl-C, and "end" when input ends.
function ask(question: string, output: NodeJS.WriteStream): Promise<boolean | "interrupt" | "end"> {
	const prompt = createInterface({ input: process.stdin, output });
	return new Promise((resolve) => {
		let answer: boolean | "interrupt" | "end" = "end";
		prompt.once("close", () => {
			// The next line starts below the question, not after it.
			if (typeof answer !== "boolean") output.write("\n");
			resolve(answer);
		});
		prompt.once("SIGINT", () => {
			answer = "interrupt";
			prompt.close();
		});
		prompt.question(question, (text) => {
			answer = /^\s*(y|yes)?\s*$/i.test(text);
			prompt.close();
		});
	});
}

// `orange link` remembers a no with an empty marker file, so it asks only once on this machine.
// Earlier versions wrote `mcpSetupDeclined` to the JSON file, which still counts.
const rivetDirectory = (): string => join(homedir(), ".rivet");
const declinedMarker = (): string => join(rivetDirectory(), "open-orange-mcp-declined");

function declinedRivetMcp(): boolean {
	if (lstatOrUndefined(declinedMarker()) !== undefined) return true;
	const text = readText(join(rivetDirectory(), "open-orange.json"));
	try {
		const preferences: unknown = text === undefined ? undefined : JSON.parse(text);
		return isRecord(preferences) && preferences.mcpSetupDeclined === true;
	} catch {
		return false;
	}
}

async function rememberDecline(): Promise<void> {
	const directory = rivetDirectory();
	if (lstatOrUndefined(directory)?.isSymbolicLink() === true) throw new Error(`${shownPath(directory)} is a symbolic link, so Orange did not save your answer`);
	await mkdir(directory, { recursive: true });
	// Creates the marker only when nothing is at its path, so it never writes through a link.
	await writeFile(declinedMarker(), "", { flag: "wx" }).catch((error: unknown) => {
		if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
	});
}

/**
 * The step at the end of `orange link`. In a terminal, it offers once to connect the detected
 * agents to the Rivet MCP for `cluster`, and remembers a no. Without a terminal, or in CI, it only
 * says how to connect. It changes no existing server, and says what to change when one pins
 * another cluster. Returns true when the user pressed Ctrl-C at the question.
 */
export async function offerRivetMcp(cluster: string, io: McpCommandIo): Promise<boolean> {
	const projectRoot = process.cwd();
	if (declinedRivetMcp()) return false;
	const result = report(projectRoot, cluster);
	const theme = createTheme(process.stderr);
	const otherCluster = otherClusterLines(theme, result, projectRoot);
	if (otherCluster.length > 0) io.error(otherCluster.join("\n"));
	if (result.agents.some((status) => status.configuredIn.length > 0)) return false;
	if (!canRun(result) || !canAsk(process.stderr)) {
		io.error(`Run orange mcp to connect your coding agent to the Rivet MCP for cluster ${cluster}.`);
		return false;
	}
	io.error(connectLines(theme, result, theme.bold(theme.fg("white", `Connect ${agentNames(result.connect)} to the Rivet MCP? Orange runs:`))).join("\n"));
	const answer = await ask("Connect now? [Y/n] ", process.stderr);
	if (answer === "interrupt") return true;
	if (answer === "end") return false;
	if (!answer) {
		await rememberDecline();
		io.error("Orange won't ask again. Run orange mcp to connect later.");
		return false;
	}
	io.error((await connectAgents(theme, result, projectRoot, 2)).lines.join("\n"));
	return false;
}

export function renderMcpHelp(theme: Theme): string {
	const option = (flags: string, description: string): string => `  ${theme.fg("orange", flags.padEnd(24))}${description}`;
	const note = (text: string): string => theme.dim(`  ${text}`);
	return [
		theme.bold("open-orange mcp"),
		"",
		"Connect your coding agents to the Rivet MCP, which gives them Rivet's tools and docs.",
		"Orange shows what it will run and asks first. It uses each agent's own command where the",
		"agent has one: claude mcp add, codex mcp add, code --add-mcp. For Cursor it adds the server",
		"to .cursor/mcp.json in this directory. It only adds a server; it never changes one.",
		`\n${theme.bold("Options")}`,
		option("--cluster <name>", "Pin the tools to this cluster"),
		option("-y, --yes", "Connect without asking"),
		option("--print", "Print the commands instead of running them"),
		option("--json", "Print one JSON object with each agent's status and install step"),
		`\n${theme.bold("Cluster")}`,
		note("The server URL pins the tools to one cluster: --cluster, then RIVET_CLUSTER, then the"),
		note("cluster that orange link saved. With none of these, the URL pins no cluster. When an"),
		note("agent's Rivet MCP pins another cluster, Orange shows the URL to set and changes nothing."),
		`\n${theme.bold("Agents")}`,
		note("Claude Code, Codex, Cursor, and VS Code: each one whose CLI (claude, codex, cursor, code) is"),
		note("on PATH, and Cursor when a .cursor folder is here or in your home directory. Orange skips an"),
		note("agent whose MCP files already name the Rivet MCP, or that has a server named rivet."),
		note("Codex signs in after it adds the server. In a terminal, finish the sign-in it shows."),
		note("Without one, Orange stops the sign-in; run codex mcp login rivet later."),
		`\n${theme.bold("Without a terminal")}`,
		note("In CI, or when stdin or stdout is not a terminal, Orange asks nothing, changes nothing, and"),
		note("prints the commands. Pass --yes to connect. orange link offers the same step once."),
		`\n${theme.bold("JSON")}`,
		note('{"type":"mcp","url":"https://mcp.rivet.dev/mcp?cluster=prod","cluster":"prod","configured":true,'),
		note(' "agents":[{"id":"claude-code","name":"Claude Code","configured":true,"configuredIn":'),
		note('  [{"path":"~/.claude.json","cluster":"prod"}],"detected":true,"cli":"/usr/local/bin/claude",'),
		note('  "install":{"command":"claude mcp add ..."}}, ...]}'),
		note("configuredIn lists the files that name the Rivet MCP. cli is the agent CLI on PATH, when there"),
		note("is one. install is a command, or a file and the config to add. --json changes nothing."),
		note('{"type":"failure","message":"...","hint":"..."}  for invalid arguments only'),
		`\n${theme.bold("Exit codes")}`,
		note("0 connected, printed, or declined, also when an agent pins another cluster"),
		note("1 an agent could not be connected · 2 invalid arguments · 130 Ctrl-C at the question"),
	].join("\n");
}

export interface McpCommandIo {
	error(message: string): void;
	log(message: string): void;
}

export async function runMcpCommand(args: readonly string[], io: McpCommandIo): Promise<number> {
	let values: { cluster?: string; json?: boolean; print?: boolean; yes?: boolean };
	try {
		({ values } = parseArgs({
			args: [...args],
			options: { cluster: { type: "string" }, json: { type: "boolean" }, print: { type: "boolean" }, yes: { short: "y", type: "boolean" } },
			strict: true,
		}));
		if (values.yes === true && (values.json === true || values.print === true)) {
			throw new Error("--yes connects agents, and --json and --print only print. Pass one of them");
		}
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		// The arguments did not parse, so `--json` anywhere asks for a JSON failure.
		if (args.includes("--json")) io.log(JSON.stringify({ hint: "Run orange mcp --help.", message, type: "failure" }));
		else io.error(`${message}. Run \`orange mcp --help\`.`);
		return 2;
	}
	const projectRoot = process.cwd();
	const result = report(projectRoot, values.cluster);
	if (values.json === true) {
		io.log(JSON.stringify(reportJson(result)));
		return 0;
	}
	const theme = createTheme(process.stdout);
	const setUp = setUpLine(theme, result);
	const lines = [...(setUp === undefined ? [] : [setUp]), ...otherClusterLines(theme, result, projectRoot)];
	if (result.connect.length === 0) {
		io.log((lines.length > 0 ? lines : noAgentLines(theme, result)).join("\n"));
		return 0;
	}
	const interactive = canAsk(process.stdout);
	const them = result.connect.length === 1 ? "it" : "them";
	if (values.print === true || (values.yes !== true && (!interactive || !canRun(result)))) {
		const heading = `${theme.fg("yellow", "!")} ${theme.bold(theme.fg("white", `Rivet MCP is not set up for ${agentNames(result.connect)}. Connect ${them}:`))}`;
		const hint = values.print !== true && canRun(result) ? ["", `  ${theme.fg("subtle", "Or run orange mcp --yes to have Orange do this.")}`] : [];
		io.log([...lines, ...connectLines(theme, result, heading), ...hint].join("\n"));
		return 0;
	}
	if (values.yes !== true) {
		io.log([...lines, ...connectLines(theme, result, theme.bold(theme.fg("white", `Connect ${agentNames(result.connect)} to the Rivet MCP? Orange runs:`)))].join("\n"));
		const answer = await ask("Connect now? [Y/n] ", process.stdout);
		if (answer !== true) {
			io.log("Nothing changed.");
			return answer === "interrupt" ? 130 : 0;
		}
	} else if (lines.length > 0) {
		io.log(lines.join("\n"));
	}
	const connected = await connectAgents(theme, result, projectRoot, interactive ? 1 : undefined);
	io.log(connected.lines.join("\n"));
	// An agent that Orange could not connect is a result it reported, not a bug.
	return connected.failed ? exitWithOutcome(1) : 0;
}
