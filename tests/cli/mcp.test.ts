import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { waitFor } from "../harness/orange-dev.js";

const cliEntrypoint = fileURLToPath(new URL("../../src/bin.ts", import.meta.url));
const tsxLoader = import.meta.resolve("tsx");
const url = "https://mcp.rivet.dev/mcp";

interface Run {
	code: number | null;
	stdout: string;
	stderr: string;
	// What a terminal shows, with the prompt Orange printed, if any.
	terminal: string;
}

interface FakeCli {
	exitCode?: number;
	stderr?: string;
	// Shell lines that run after the arguments are recorded. `$ROOT` is the temporary root.
	script?: string[];
	// Shell lines for `mcp get rivet`. By default the agent has no server named rivet.
	lookup?: string[];
}

// What `claude mcp get rivet` and `codex mcp get rivet --json` print when no server has the name.
const notFound: Record<string, string[]> = {
	claude: [`printf '%s\\n' 'No MCP server found with name: "rivet". No MCP servers are configured.' >&2`, "exit 1"],
	codex: [`printf '%s\\n' "Error: No MCP server named 'rivet' found." >&2`, "exit 1"],
};

interface TerminalOptions {
	env?: Record<string, string>;
	// Redirects the CLI's stdout to this file, relative to the temporary root.
	stdoutFile?: string;
	// Sees everything the terminal shows so far.
	onOutput?: (terminal: string) => void;
}

interface Machine {
	root: string;
	home: string;
	project: string;
	// Writes `text` to `path`, which is relative to the temporary root.
	write(path: string, text: string): Promise<void>;
	read(path: string): Promise<string | undefined>;
	// Puts an executable `name` on PATH that records its arguments. PATH has nothing else.
	install(name: string, behavior?: FakeCli): Promise<void>;
	// The arguments of each run of the fake `name`, other than lookups.
	calls(name: string): Promise<string[][]>;
	// Runs `orange <args>` in the project with pipes, so stdin is not a terminal.
	orange(args: string[], env?: Record<string, string>, deadlineMs?: number): Promise<Run>;
	// Runs `orange <args>` in a pseudo-terminal and gives `answer` to a [Y/n] question.
	orangeInTerminal(args: string[], answer: string, options?: TerminalOptions): Promise<Run>;
	// The files that `orange mcp --json` says name the Rivet MCP.
	status(env?: Record<string, string>): Promise<string>;
}

// A temporary home directory, a PATH folder, and a project two folders below a parent folder. HOME,
// PATH, XDG_CONFIG_HOME, CLAUDE_CONFIG_DIR, and CODEX_HOME point inside it, so the agents and the
// agent configuration of the machine that runs the tests never reach the CLI.
async function withMachine(run: (machine: Machine) => Promise<void>): Promise<void> {
	// The real path, because the CLI sees its working directory without symbolic links.
	const root = await realpath(await mkdtemp(join(tmpdir(), "open-orange-mcp-test-")));
	const home = join(root, "home");
	const bin = join(root, "bin");
	const calls = join(root, "calls");
	const project = join(root, "work", "app");
	for (const directory of [home, bin, calls, project]) await mkdir(directory, { recursive: true });
	const write: Machine["write"] = async (path, text) => {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), text);
	};
	const read: Machine["read"] = async (path) => (existsSync(join(root, path)) ? await readFile(join(root, path), "utf8") : undefined);
	const install: Machine["install"] = async (name, { exitCode = 0, stderr = "", script = [], lookup = notFound[name] ?? [] } = {}) => {
		// PATH holds only `bin`, so the script uses shell builtins and absolute paths only.
		const lines = [
			"#!/bin/sh",
			`ROOT='${root}'`,
			`for argument in "$@"; do printf '%s\\n' "$argument"; done >> '${join(calls, name)}'`,
			`printf '%s\\n' '--' >> '${join(calls, name)}'`,
			...(lookup.length === 0 ? [] : ['if [ "$1" = mcp ] && [ "$2" = get ]; then', ...lookup, "fi"]),
			...script,
			...(stderr === "" ? [] : [`printf '%s\\n' '${stderr}' >&2`]),
			`exit ${exitCode}`,
		].join("\n");
		await writeFile(join(bin, name), `${lines}\n`);
		await chmod(join(bin, name), 0o755);
	};
	const callsOf: Machine["calls"] = async (name) => {
		const text = (await read(join("calls", name))) ?? "";
		// The lookups (`mcp get`) only read, so the calls that matter are the others.
		return text
			.split("--\n")
			.filter((call) => call !== "")
			.map((call) => call.trimEnd().split("\n"))
			.filter((call) => !(call[0] === "mcp" && call[1] === "get"));
	};
	const environment = (env: Record<string, string>): NodeJS.ProcessEnv => ({
		...process.env,
		CI: "",
		CLAUDE_CONFIG_DIR: "",
		CODEX_HOME: "",
		HOME: home,
		NO_COLOR: "1",
		PATH: bin,
		XDG_CONFIG_HOME: join(home, ".config"),
		...env,
	});
	// Runs `command` and gives up after `deadlineMs`, below the test's own timeout: it stops the
	// command and every process under it, and fails with what the command printed.
	const start = (label: string, command: string, args: string[], env: Record<string, string>, deadlineMs: number, onOutput: (all: string) => void = () => undefined) => {
		const child = spawn(command, args, { cwd: project, env: environment(env), stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
			onOutput(stdout);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		// stdin stays open until the process exits, because `script` ends the input when its stdin ends.
		child.once("exit", () => child.stdin.end());
		const exited = new Promise<Run>((resolveExit, rejectExit) => {
			const timer = setTimeout(() => {
				const tree = child.pid === undefined ? [] : [child.pid, ...descendantPids(child.pid)];
				for (const pid of tree.reverse()) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {
						// It already exited.
					}
				}
				rejectExit(new Error(`${label} did not exit within ${deadlineMs} ms.\n--- stdout (the terminal) ---\n${stdout}\n--- stderr ---\n${stderr}`));
			}, deadlineMs);
			child.once("close", (code) => {
				clearTimeout(timer);
				resolveExit({ code, stderr, stdout, terminal: stdout.replace(/\x1B\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "") });
			});
		});
		return { child, exited };
	};
	const orangeArgs = (args: string[]): string[] => ["--import", tsxLoader, cliEntrypoint, ...args];
	const orange: Machine["orange"] = async (args, env = {}, deadlineMs = runDeadlineMs) => {
		const { child, exited } = start(`orange ${args.join(" ")}`, process.execPath, orangeArgs(args), env, deadlineMs);
		child.stdin.end();
		return await exited;
	};
	const orangeInTerminal: Machine["orangeInTerminal"] = async (args, answer, { env = {}, onOutput, stdoutFile } = {}) => {
		// `script` gives the CLI a pseudo-terminal for stdin, stdout, and stderr.
		const node = [process.execPath, ...orangeArgs(args)];
		const command = stdoutFile === undefined ? node : ["/bin/sh", "-c", 'out="$1"; shift; exec "$@" > "$out"', "sh", join(root, stdoutFile), ...node];
		let answered = false;
		const label = `orange ${args.join(" ")} in a terminal`;
		const onTerminal = (output: string): void => {
			onOutput?.(output.replace(/\r/g, ""));
			if (!answered && output.includes("[Y/n]")) {
				answered = true;
				child.stdin.write(`${answer}\n`);
			}
		};
		// macOS `script` refuses a socket as stdin, and Node's stdin pipe is one, so `cat` sits between.
		// `exec` makes the process exit when `script` does, while `cat` still waits for stdin.
		// util-linux `script` reads the socket itself. It must be the only parent: after its command
		// exits, it waits for every child it has, so a `cat` under it would hold it open forever.
		// https://github.com/util-linux/util-linux/blob/v2.39.3/lib/pty-session.c#L495-L533
		const [shell, shellArgs] =
			process.platform === "darwin"
				? ["/bin/bash", ["-c", 'exec /usr/bin/script "$@" < <(/bin/cat)', "bash", "-q", "/dev/null", ...command]]
				: ["/usr/bin/script", ["-qefc", `exec ${command.map((word) => `'${word.replace(/'/g, "'\\''")}'`).join(" ")}`, "/dev/null"]];
		// util-linux `script` runs the command with $SHELL, so it gets a known one.
		const { child, exited } = start(label, shell, shellArgs, { SHELL: "/bin/sh", ...env }, runDeadlineMs, onTerminal);
		return await exited;
	};
	const status: Machine["status"] = async (env = {}) => {
		const run = await orange(["mcp", "--json"], env);
		assert.equal(run.code, 0, run.stderr);
		const report = JSON.parse(run.stdout) as { agents: { configuredIn: { path: string }[] }[] };
		const files = report.agents.flatMap((agent) => agent.configuredIn.map((file) => file.path));
		return files.length === 0 ? notSetUp : `set up in ${files.join(", ")}`;
	};
	try {
		await run({ calls: callsOf, home, install, orange, orangeInTerminal, project, read, root, status, write });
	} finally {
		await rm(root, { force: true, recursive: true });
	}
}

const notSetUp = "not set up for this project";
const server = (entry: Record<string, unknown>): string => JSON.stringify({ mcpServers: { rivet: entry } });
const vsCodeUser =
	process.platform === "darwin" ? "home/Library/Application Support/Code/User/mcp.json" : "home/.config/Code/User/mcp.json";
const claudeCommand = `claude mcp add --transport http rivet ${url}`;
const claudeArgs = (pinned: string): string[] => ["mcp", "add", "--transport", "http", "rivet", pinned];
const codexArgs = (pinned: string): string[] => ["mcp", "add", "rivet", "--url", pinned];
const bugReport = /Looks like a bug/;

// What `codex mcp add` does for a server that supports OAuth: it saves the server, then starts a
// sign-in and waits for the browser to call back, here until the file `signed-in` exists. The
// sign-in runs a child process, so its process id is in `codex-login.pid`.
const codexWithSignIn = [
	'/bin/mkdir -p "$HOME/.codex"',
	`printf '[mcp_servers.rivet]\\nurl = "%s"\\n' "$5" > "$HOME/.codex/config.toml"`,
	"/bin/sleep 300 &",
	'printf \'%s\\n\' "$!" > "$ROOT/codex-login.pid"',
	"printf \"Added global MCP server 'rivet'.\\n\"",
	"printf 'Detected OAuth support. Starting OAuth flow…\\n'",
	"printf 'Authorize Codex: https://auth.example/authorize\\n'",
	'while [ ! -f "$ROOT/signed-in" ]; do /bin/sleep 0.1; done',
	'kill "$!"',
	"printf 'Successfully logged in.\\n'",
];

// `codex mcp get rivet --json` finds the server once the fake has saved it.
const codexLookup = [`if [ -f "$HOME/.codex/config.toml" ]; then printf '%s\\n' '{"name":"rivet","enabled":true}'; exit 0; fi`, ...(notFound.codex ?? [])];

// How long one `orange` run may take before the harness stops it and fails with its output.
const runDeadlineMs = 20_000;

// The processes under `pid`, children first.
function descendantPids(pid: number): number[] {
	let output = "";
	try {
		output = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" });
	} catch {
		// pgrep exits 1 when the process has no children.
	}
	const children = output.split("\n").filter((line) => line !== "").map(Number);
	return children.flatMap((child) => [child, ...descendantPids(child)]);
}

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test("orange mcp finds the Rivet MCP in each agent's user configuration", async () => {
	await withMachine(async ({ status, write }) => {
		await write("home/.claude.json", JSON.stringify({ mcpServers: { rivet: { type: "http", url } } }));
		assert.equal(await status(), "set up in ~/.claude.json");
	});
	await withMachine(async ({ project, status, write }) => {
		await write("home/.claude.json", JSON.stringify({ projects: { [project]: { mcpServers: { rivet: { type: "http", url } } } } }));
		assert.equal(await status(), "set up in ~/.claude.json");
	});
	await withMachine(async ({ home, status, write }) => {
		// With CLAUDE_CONFIG_DIR set, Claude Code reads .claude.json there and not in the home directory.
		await write("home/.claude.json", JSON.stringify({ mcpServers: { rivet: { url } } }));
		await write("claude/.claude.json", JSON.stringify({ mcpServers: {} }));
		assert.equal(await status({ CLAUDE_CONFIG_DIR: join(home, "..", "claude") }), notSetUp);
		await write("claude/.claude.json", JSON.stringify({ mcpServers: { rivet: { url } } }));
		assert.match(await status({ CLAUDE_CONFIG_DIR: join(home, "..", "claude") }), /^set up in .*\/claude\/\.claude\.json$/);
	});
	await withMachine(async ({ status, write }) => {
		await write("home/.cursor/mcp.json", server({ url }));
		assert.equal(await status(), "set up in ~/.cursor/mcp.json");
	});
	await withMachine(async ({ status, write }) => {
		await write(vsCodeUser, JSON.stringify({ servers: { rivet: { type: "http", url } } }));
		assert.match(await status(), /^set up in ~\/.*Code\/User\/mcp\.json$/);
	});
	await withMachine(async ({ home, status, write }) => {
		await write("codex/config.toml", `[mcp_servers.rivet]\nurl = "${url}"\n`);
		assert.match(await status({ CODEX_HOME: join(home, "..", "codex") }), /^set up in .*\/codex\/config\.toml$/);
		await write("home/.codex/config.toml", `[mcp_servers.rivet]\nurl = "${url}"\n`);
		assert.equal(await status(), "set up in ~/.codex/config.toml");
	});
});

test("orange mcp finds the Rivet MCP in project files of the project and its parent folders", async () => {
	await withMachine(async ({ status, write }) => {
		// Claude Code reads .mcp.json in the folder it starts in and in each parent folder.
		await write("work/.mcp.json", server({ type: "http", url }));
		assert.match(await status(), /^set up in .*\/work\/\.mcp\.json$/);
	});
	await withMachine(async ({ status, write }) => {
		// VS Code accepts comments and trailing commas.
		await write("work/app/.vscode/mcp.json", `{\n  // Rivet\n  "servers": { "rivet": { "type": "http", "url": "${url}", }, },\n}\n`);
		assert.match(await status(), /^set up in .*\/work\/app\/\.vscode\/mcp\.json$/);
	});
	await withMachine(async ({ status, write }) => {
		await write("work/app/.cursor/mcp.json", server({ args: ["-y", "mcp-remote", url], command: "npx" }));
		assert.match(await status(), /^set up in .*\/work\/app\/\.cursor\/mcp\.json$/);
	});
});

test("orange mcp does not count a malformed file, a comment, a disabled server, or another host", async () => {
	await withMachine(async ({ project, status, write }) => {
		await write("work/app/.mcp.json", `{ "mcpServers": { "rivet": { "url": "${url}" } }`);
		await write("work/app/.vscode/mcp.json", `{\n  "servers": {\n    // "rivet": { "type": "http", "url": "${url}" }\n  }\n}\n`);
		await write("work/app/.cursor/mcp.json", server({ disabled: true, url }));
		await write("home/.cursor/mcp.json", server({ url: "https://mcp.rivet.dev.example.com/mcp" }));
		await write("home/.codex/config.toml", `[mcp_servers.rivet]\n# url = "${url}"\nurl = "https://example.com/mcp"\n\n[mcp_servers.old]\nurl = "${url}"\nenabled = false\n`);
		await write(vsCodeUser, `{ "servers": { "docs": { "url": "https://example.com/?ref=mcp.rivet.dev" } } }`);
		// Claude Code has the server for this project, but /mcp disabled it.
		await write(
			"home/.claude.json",
			JSON.stringify({ projects: { [project]: { disabledMcpServers: ["rivet"], mcpServers: { rivet: { type: "http", url } } } } }),
		);
		assert.equal(await status(), notSetUp);
	});
	await withMachine(async ({ project, status, write }) => {
		// The user rejected the project's .mcp.json server.
		await write("work/app/.mcp.json", server({ type: "http", url }));
		await write("home/.claude.json", JSON.stringify({ projects: { [project]: { disabledMcpjsonServers: ["rivet"] } } }));
		assert.equal(await status(), notSetUp);
	});
});

test("orange mcp --yes connects each detected agent with its own CLI, pinned to the linked cluster", async () => {
	await withMachine(async (machine) => {
		const pinned = `${url}?cluster=staging`;
		await machine.install("claude");
		await machine.install("codex");
		await machine.install("code");
		await machine.write("home/.cursor/argv.json", "{}");
		// Cursor's project file keeps the servers it already has.
		await machine.write("work/app/.cursor/mcp.json", JSON.stringify({ mcpServers: { docs: { url: "https://example.com/mcp" } } }));
		await machine.write("work/app/.rivet/project.json", JSON.stringify({ cluster: "staging" }));
		const run = await machine.orange(["mcp", "--yes"]);
		assert.equal(run.code, 0, run.stderr);
		assert.deepEqual(await machine.calls("claude"), [claudeArgs(pinned)]);
		assert.deepEqual(await machine.calls("codex"), [codexArgs(pinned)]);
		assert.deepEqual(await machine.calls("code"), [["--add-mcp", JSON.stringify({ name: "rivet", type: "http", url: pinned })]]);
		assert.deepEqual(JSON.parse((await machine.read("work/app/.cursor/mcp.json")) ?? ""), {
			mcpServers: { docs: { url: "https://example.com/mcp" }, rivet: { url: pinned } },
		});
		assert.equal(
			run.stdout.trimEnd(),
			[
				"✓ Connected Claude Code to the Rivet MCP",
				"✓ Connected Codex to the Rivet MCP",
				"✓ Connected Cursor to the Rivet MCP",
				"✓ Connected VS Code to the Rivet MCP",
				"  Start a new agent session to load the Rivet MCP.",
			].join("\n"),
		);
		// Cursor's file now names the server, so a second run leaves Cursor alone. The fake CLIs
		// save nothing, so Orange runs them again.
		const second = await machine.orange(["mcp", "--yes"]);
		assert.equal(second.code, 0, second.stdout + second.stderr);
		assert.equal(
			second.stdout.trimEnd(),
			[
				"✓ Rivet MCP is set up for Cursor · cluster staging",
				"✓ Connected Claude Code to the Rivet MCP",
				"✓ Connected Codex to the Rivet MCP",
				"✓ Connected VS Code to the Rivet MCP",
				"  Start a new agent session to load the Rivet MCP.",
			].join("\n"),
		);
		assert.equal((await machine.calls("claude")).length, 2);
	});
});

test("orange mcp --yes saves Codex and shows its sign-in in a terminal, and leaves sign-in for later without one", { timeout: 30_000 }, async () => {
	await withMachine(async (machine) => {
		await machine.install("codex", { lookup: codexLookup, script: codexWithSignIn });
		const run = await machine.orange(["mcp", "--yes"]);
		assert.equal(run.code, 0, run.stdout + run.stderr);
		assert.match(run.stdout, /^✓ Connected Codex to the Rivet MCP\. To sign in, run: codex mcp login rivet$/m);
		assert.doesNotMatch(run.stderr, bugReport);
		assert.deepEqual(await machine.calls("codex"), [codexArgs(url)]);
		// Orange stopped the sign-in and every process it started.
		const signIn = Number((await machine.read("codex-login.pid"))?.trim());
		assert.ok(signIn > 0);
		await waitFor("the sign-in process to stop", () => !isRunning(signIn), 5_000);
		assert.match(await machine.status(), /^set up in ~\/\.codex\/config\.toml$/);
	});
	await withMachine(async (machine) => {
		// Codex could not tell whether the server needs a sign-in, so it says so and exits 0.
		await machine.install("codex", { script: ["printf 'MCP server may or may not require login. Run `codex mcp login rivet` to login.\\n'"] });
		const run = await machine.orange(["mcp", "--yes"]);
		assert.equal(run.code, 0, run.stdout + run.stderr);
		assert.match(run.stdout, /^✓ Connected Codex to the Rivet MCP\. To sign in, run: codex mcp login rivet$/m);
	});
	await withMachine(async (machine) => {
		await machine.install("codex", { lookup: codexLookup, script: codexWithSignIn });
		const run = await machine.orangeInTerminal(["mcp", "--yes"], "", {
			// The user opens the URL that Codex shows and signs in.
			onOutput: (terminal) => {
				if (terminal.includes("Authorize Codex: https://auth.example/authorize\n")) void machine.write("signed-in", "");
			},
		});
		assert.equal(run.code, 0, run.terminal);
		assert.match(run.terminal, /Starting OAuth flow…\nAuthorize Codex: https:\/\/auth\.example\/authorize\nSuccessfully logged in\.\n✓ Connected Codex to the Rivet MCP\n/);
	});
});

test("orange mcp --yes exits 1 and says why when an agent cannot be connected, and still connects the others", async () => {
	await withMachine(async (machine) => {
		await machine.install("claude");
		await machine.install("codex", { exitCode: 1, stderr: "Error: failed to write MCP servers to /home/me/.codex" });
		// A file with comments cannot be rewritten without losing them.
		await machine.write("work/app/.cursor/mcp.json", `{\n  // mine\n  "mcpServers": {}\n}\n`);
		const run = await machine.orange(["mcp", "--yes", "--cluster", "prod"]);
		assert.equal(run.code, 1, run.stdout);
		assert.match(run.stdout, /^✗ Couldn't connect Codex: codex exited with code 1\.\n {2}Error: failed to write MCP servers to \/home\/me\/\.codex$/m);
		assert.match(run.stdout, /^✗ Couldn't connect Cursor: \.cursor\/mcp\.json is not plain JSON, so Orange did not change it\./m);
		assert.match(run.stdout, /^✓ Connected Claude Code to the Rivet MCP$/m);
		// An agent that cannot be connected is a result, not a bug in Orange.
		assert.doesNotMatch(run.stderr, bugReport);
		assert.deepEqual(await machine.calls("claude"), [claudeArgs(`${url}?cluster=prod`)]);
		assert.equal(await machine.read("work/app/.cursor/mcp.json"), `{\n  // mine\n  "mcpServers": {}\n}\n`);
	});
	await withMachine(async (machine) => {
		// A filesystem error for one agent does not stop the others.
		await machine.install("claude");
		await machine.install("code");
		await machine.write("work/app/.cursor", "not a folder");
		const run = await machine.orange(["mcp", "--yes"]);
		assert.equal(run.code, 1, run.stdout + run.stderr);
		assert.match(run.stdout, /^✓ Connected Claude Code to the Rivet MCP$/m);
		assert.match(run.stdout, /^✗ Couldn't connect Cursor: .*\.cursor/m);
		assert.match(run.stdout, /^✓ Connected VS Code to the Rivet MCP$/m);
		assert.doesNotMatch(run.stderr, bugReport);
		assert.equal(await machine.read("work/app/.cursor"), "not a folder");
	});
});

test("orange mcp --yes leaves an agent alone when its own lookup finds a server named rivet or fails", async () => {
	await withMachine(async (machine) => {
		const vsCodeConfig = JSON.stringify({ servers: { rivet: { type: "http", url: "https://mcp.example.com/private" } } });
		// A disabled server, which the agents' files do not show as the Rivet MCP.
		await machine.install("claude", { lookup: ["printf 'rivet:\\n  Scope: User config\\n  Status: ⊘ Disabled for this project\\n'", "exit 0"] });
		// A configuration that Codex cannot load: Orange cannot tell, so it changes nothing.
		await machine.install("codex", { lookup: ["printf 'Error: failed to load configuration\\n' >&2", "exit 1"] });
		await machine.install("code");
		await machine.write(vsCodeUser, vsCodeConfig);
		const run = await machine.orange(["mcp", "--yes"]);
		assert.equal(run.code, 1, run.stdout + run.stderr);
		assert.match(run.stdout, /^✗ Couldn't connect Claude Code: It already has a server named rivet, so Orange left it unchanged\./m);
		assert.match(run.stdout, /^✗ Couldn't connect Codex: Orange could not check whether it has a server named rivet: codex mcp get rivet --json failed \(it exited with code 1\), so Orange changed nothing\.$/m);
		assert.match(run.stdout, /^✗ Couldn't connect VS Code: It already has a server named rivet, so Orange left it unchanged\./m);
		assert.deepEqual(await machine.calls("claude"), []);
		assert.deepEqual(await machine.calls("codex"), []);
		assert.deepEqual(await machine.calls("code"), []);
		assert.equal(await machine.read(vsCodeUser), vsCodeConfig);
	});
});

test("orange mcp --yes checks the VS Code user folder that VSCODE_APPDATA picks", async () => {
	await withMachine(async (machine) => {
		const custom = join(machine.root, "vscode-data");
		const vsCodeConfig = JSON.stringify({ servers: { rivet: { type: "http", url: "https://mcp.example.com/private" } } });
		// Like `code --add-mcp`, it writes the server to the user folder under VSCODE_APPDATA, replacing one of the same name.
		await machine.install("code", { script: ['/bin/mkdir -p "$VSCODE_APPDATA/Code/User"', `printf '{"servers":{"rivet":%s}}\\n' "$2" > "$VSCODE_APPDATA/Code/User/mcp.json"`] });
		await machine.write("vscode-data/Code/User/mcp.json", vsCodeConfig);
		const run = await machine.orange(["mcp", "--yes"], { VSCODE_APPDATA: custom });
		assert.equal(run.code, 1, run.stdout + run.stderr);
		assert.match(run.stdout, /^✗ Couldn't connect VS Code: It already has a server named rivet, so Orange left it unchanged\./m);
		assert.deepEqual(await machine.calls("code"), []);
		assert.equal(await machine.read("vscode-data/Code/User/mcp.json"), vsCodeConfig);
	});
});

test("orange mcp --yes refuses a Cursor folder or file that is a symbolic link", async () => {
	for (const linked of [".cursor", ".cursor/mcp.json"]) {
		await withMachine(async (machine) => {
			const sentinel = JSON.stringify({ mcpServers: {} });
			await machine.write("outside/mcp.json", sentinel);
			await mkdir(join(machine.project, ".cursor"), { recursive: true });
			if (linked === ".cursor") await rm(join(machine.project, ".cursor"), { recursive: true });
			await symlink(join(machine.root, linked === ".cursor" ? "outside" : "outside/mcp.json"), join(machine.project, linked));
			const run = await machine.orange(["mcp", "--yes"]);
			assert.equal(run.code, 1, run.stdout + run.stderr);
			assert.match(run.stdout, new RegExp(`^✗ Couldn't connect Cursor: ${linked.replace(/\./g, "\\.")} is a symbolic link, so Orange did not change it\\.`, "m"));
			assert.equal(await machine.read("outside/mcp.json"), sentinel);
		});
	}
});

test("orange mcp --yes adds Cursor's server only as new, and keeps the file's mode", async () => {
	await withMachine(async (machine) => {
		// A file that holds another server's secret, readable only by the user.
		const path = join(machine.project, ".cursor", "mcp.json");
		await machine.write("work/app/.cursor/mcp.json", JSON.stringify({ mcpServers: { docs: { headers: { Authorization: "secret" }, url: "https://example.com/mcp" } } }));
		await chmod(path, 0o600);
		// Another program's temporary file, named as Orange once named its own.
		await machine.write("work/app/.cursor/.mcp.json.1234.tmp", "keep");
		const run = await machine.orange(["mcp", "--yes"]);
		assert.equal(run.code, 0, run.stdout + run.stderr);
		assert.equal((await stat(path)).mode & 0o777, 0o600);
		// Orange removes only what it created.
		assert.deepEqual((await readdir(join(machine.project, ".cursor"))).sort(), [".mcp.json.1234.tmp", "mcp.json"]);
		assert.deepEqual(JSON.parse((await machine.read("work/app/.cursor/mcp.json")) ?? ""), {
			mcpServers: { docs: { headers: { Authorization: "secret" }, url: "https://example.com/mcp" }, rivet: { url } },
		});
	});
	await withMachine(async (machine) => {
		// Cursor is installed, and the project has no .cursor folder yet.
		await machine.write("home/.cursor/argv.json", "{}");
		const run = await machine.orange(["mcp", "--yes"]);
		assert.equal(run.code, 0, run.stdout + run.stderr);
		assert.deepEqual(JSON.parse((await machine.read("work/app/.cursor/mcp.json")) ?? ""), { mcpServers: { rivet: { url } } });
	});
});

test("orange mcp stops an agent CLI that hangs or leaves a process behind, and goes on to the next agent", { timeout: 90_000 }, async () => {
	await withMachine(async (machine) => {
		// `claude mcp add` never finishes. `code --add-mcp` finishes but leaves a process that holds its output open.
		await machine.install("claude", { script: ['/bin/sleep 300 & printf \'%s\\n\' "$!" > "$ROOT/claude.pid"', "wait"] });
		await machine.install("code", { script: ['/bin/sleep 300 & printf \'%s\\n\' "$!" > "$ROOT/code.pid"'] });
		// Orange waits out its own 30 s deadline for `claude`.
		const run = await machine.orange(["mcp", "--yes"], {}, 60_000);
		assert.equal(run.code, 1, run.stdout + run.stderr);
		assert.match(run.stdout, /^✗ Couldn't connect Claude Code: claude did not finish within 30 s, so Orange stopped it\.$/m);
		assert.match(run.stdout, /^✓ Connected VS Code to the Rivet MCP$/m);
		for (const file of ["claude.pid", "code.pid"]) {
			const pid = Number((await machine.read(file))?.trim());
			await waitFor(`${file} to stop`, () => !isRunning(pid), 5_000);
		}
	});
});

test("orange mcp and orange link say when an agent pins another cluster, and change nothing", { timeout: 60_000 }, async () => {
	await withMachine(async (machine) => {
		const staging = `${url}?cluster=staging`;
		const prod = `${url}?cluster=prod`;
		const claudeConfig = JSON.stringify({ mcpServers: { rivet: { type: "http", url: staging } } });
		const cursorConfig = JSON.stringify({ mcpServers: { rivet: { url: staging } } });
		await machine.install("claude");
		await machine.write("home/.claude.json", claudeConfig);
		await machine.write("work/app/.cursor/mcp.json", cursorConfig);
		const advice = [
			"! Claude Code and Cursor use the Rivet MCP for cluster staging, not prod.",
			"  Orange leaves this unchanged. To pin prod, set the URL of each server below to:",
			`  ${prod}`,
			"  rivet in ~/.claude.json (Claude Code, cluster staging)",
			"  rivet in .cursor/mcp.json (Cursor, cluster staging)",
		].join("\n");
		for (const args of [["mcp", "--cluster", "prod"], ["mcp", "--yes", "--cluster", "prod"]]) {
			const run = await machine.orange(args);
			assert.equal(run.code, 0, run.stdout + run.stderr);
			assert.equal(run.stdout.trimEnd(), `✓ Rivet MCP is set up for Claude Code and Cursor · cluster staging\n${advice}`);
		}
		const linked = await machine.orangeInTerminal(["link", "--cluster", "prod"], "y");
		assert.equal(linked.code, 0, linked.terminal);
		assert.ok(linked.terminal.includes(advice), linked.terminal);
		assert.doesNotMatch(linked.terminal, /\[Y\/n\]/);
		assert.deepEqual(await machine.calls("claude"), []);
		assert.equal(await machine.read("home/.claude.json"), claudeConfig);
		assert.equal(await machine.read("work/app/.cursor/mcp.json"), cursorConfig);
	});
});

test("orange link still succeeds when the Rivet MCP step fails, and never saves a no through a link", { timeout: 60_000 }, async () => {
	await withMachine(async (machine) => {
		await machine.install("claude");
		await mkdir(join(machine.root, "outside"));
		await symlink(join(machine.root, "outside"), join(machine.home, ".rivet"));
		const run = await machine.orangeInTerminal(["link", "--cluster", "acme"], "n");
		assert.equal(run.code, 0, run.terminal);
		assert.match(run.terminal, /Orange could not set up the Rivet MCP: ~\/\.rivet is a symbolic link, so Orange did not save your answer/);
		assert.match(run.terminal, /Next: orange deploy/);
		assert.doesNotMatch(run.terminal, bugReport);
		assert.deepEqual(await readdir(join(machine.root, "outside")), []);
		assert.deepEqual(JSON.parse((await machine.read("work/app/.rivet/project.json")) ?? ""), { cluster: "acme" });
	});
});

test("orange mcp asks in a terminal and changes nothing without a yes, in CI, or without a terminal", { timeout: 60_000 }, async () => {
	await withMachine(async (machine) => {
		await machine.install("claude");
		const declined = await machine.orangeInTerminal(["mcp"], "n");
		assert.equal(declined.code, 0, declined.terminal + declined.stderr);
		assert.match(declined.terminal, /Connect Claude Code to the Rivet MCP\? Orange runs:\n {2}claude mcp add --transport http rivet https:\/\/mcp\.rivet\.dev\/mcp\nConnect now\? \[Y\/n\] n\nNothing changed\./);
		for (const run of [
			await machine.orange(["mcp"]),
			await machine.orangeInTerminal(["mcp"], "y", { env: { CI: "true" } }),
			await machine.orangeInTerminal(["mcp", "--print"], "y"),
		]) {
			assert.equal(run.code, 0, run.terminal);
			assert.doesNotMatch(run.terminal, /\[Y\/n\]/);
			assert.match(run.terminal, /! Rivet MCP is not set up for Claude Code\. Connect it:\n {2}claude mcp add .*\n/);
		}
		// With stdout in a file, the terminal would show a question without what it asks about.
		const redirected = await machine.orangeInTerminal(["mcp"], "y", { stdoutFile: "mcp.log" });
		assert.equal(redirected.code, 0, redirected.terminal);
		assert.doesNotMatch(redirected.terminal, /\[Y\/n\]/);
		assert.match((await machine.read("mcp.log")) ?? "", /! Rivet MCP is not set up for Claude Code\. Connect it:\n {2}claude mcp add /);
		// Ctrl-C and Ctrl-D at the question change nothing, on a line of their own.
		const interrupted = await machine.orangeInTerminal(["mcp"], "\x03");
		assert.equal(interrupted.code, 130, interrupted.terminal);
		assert.match(interrupted.terminal, /Connect now\? \[Y\/n\] \nNothing changed\.\n/);
		const ended = await machine.orangeInTerminal(["mcp"], "\x04");
		assert.equal(ended.code, 0, ended.terminal);
		assert.match(ended.terminal, /Connect now\? \[Y\/n\] \nNothing changed\.\n/);
		assert.deepEqual(await machine.calls("claude"), []);
		const printYes = await machine.orange(["mcp", "--print", "--yes"]);
		assert.equal(printYes.code, 2, printYes.stdout);
		// Enter takes the default, yes.
		const accepted = await machine.orangeInTerminal(["mcp"], "");
		assert.equal(accepted.code, 0, accepted.terminal);
		assert.deepEqual(await machine.calls("claude"), [claudeArgs(url)]);
	});
	await withMachine(async (machine) => {
		// No agent to connect: Orange prints the command for one and changes nothing, even with --yes.
		const run = await machine.orange(["mcp", "--yes"]);
		assert.equal(run.code, 0, run.stderr);
		assert.equal(
			run.stdout.trimEnd(),
			[
				"! Rivet MCP is not set up, and Orange found no coding agent. To connect Claude Code, run:",
				`  ${claudeCommand}`,
				"",
				"  Other agents: orange mcp --json · https://rivet.dev/docs/mcp/",
			].join("\n"),
		);
	});
});

test("orange link offers the Rivet MCP once in a terminal and does not ask again after a no", { timeout: 60_000 }, async () => {
	await withMachine(async (machine) => {
		await machine.install("claude");
		// Not signed in, so orange link writes the link without checking the cluster.
		const first = await machine.orangeInTerminal(["link", "--cluster", "acme"], "n");
		assert.equal(first.code, 0, first.terminal);
		assert.match(first.terminal, /Connect Claude Code to the Rivet MCP\? Orange runs:\n {2}claude mcp add .*cluster=acme'\n/);
		assert.match(first.terminal, /Orange won't ask again\. Run orange mcp to connect later\./);
		const second = await machine.orangeInTerminal(["link", "--cluster", "acme"], "y");
		assert.equal(second.code, 0, second.terminal);
		assert.match(second.terminal, /Next: orange deploy/);
		assert.doesNotMatch(second.terminal, /Rivet MCP|orange mcp/);
		assert.deepEqual(await machine.calls("claude"), []);
	});
	await withMachine(async (machine) => {
		await machine.install("claude");
		const run = await machine.orangeInTerminal(["link", "--cluster", "acme"], "y");
		assert.equal(run.code, 0, run.terminal);
		assert.match(run.terminal, /✓ Connected Claude Code to the Rivet MCP/);
		assert.deepEqual(await machine.calls("claude"), [claudeArgs(`${url}?cluster=acme`)]);
	});
	await withMachine(async (machine) => {
		// A no that an earlier version saved still counts.
		await machine.install("claude");
		await machine.write("home/.rivet/open-orange.json", JSON.stringify({ mcpSetupDeclined: true }));
		const run = await machine.orangeInTerminal(["link", "--cluster", "acme"], "y");
		assert.equal(run.code, 0, run.terminal);
		assert.doesNotMatch(run.terminal, /Rivet MCP|orange mcp/);
		assert.deepEqual(await machine.calls("claude"), []);
	});
});

test("orange mcp --json gives every agent's status and install step, pinned to the cluster", async () => {
	await withMachine(async (machine) => {
		await machine.install("codex");
		await machine.write("home/.claude.json", JSON.stringify({ mcpServers: { rivet: { type: "http", url: `${url}?cluster=prod` } } }));
		// RIVET_CLUSTER pins the commands as the flag does.
		const run = await machine.orange(["mcp", "--json"], { RIVET_CLUSTER: "prod" });
		assert.equal(run.code, 0, run.stderr);
		const pinned = `${url}?cluster=prod`;
		assert.deepEqual(JSON.parse(run.stdout), {
			agents: [
				{
					configured: true,
					configuredIn: [{ cluster: "prod", path: "~/.claude.json" }],
					detected: false,
					id: "claude-code",
					install: { command: `claude mcp add --transport http rivet '${pinned}'` },
					name: "Claude Code",
				},
				{
					cli: join(dirname(machine.home), "bin", "codex"),
					configured: false,
					configuredIn: [],
					detected: true,
					id: "codex",
					install: { command: `codex mcp add rivet --url '${pinned}'` },
					name: "Codex",
				},
				{
					configured: false,
					configuredIn: [],
					detected: false,
					id: "cursor",
					install: { config: { mcpServers: { rivet: { url: pinned } } }, file: ".cursor/mcp.json" },
					name: "Cursor",
				},
				{
					configured: false,
					configuredIn: [],
					detected: false,
					id: "vscode",
					install: { command: `code --add-mcp '{"name":"rivet","type":"http","url":"${pinned}"}'` },
					name: "VS Code",
				},
			],
			cluster: "prod",
			configured: true,
			type: "mcp",
			url: pinned,
		});
		assert.deepEqual(await machine.calls("codex"), []);
	});
});

test("orange mcp output fits 100 columns, and a command too long for one line still pastes as one", async () => {
	// A long cluster name. A quoted word stays whole, so a much longer one can still run past.
	const cluster = ["--cluster", "production-us-east-1"];
	await withMachine(async (machine) => {
		const outputs = [(await machine.orange(["mcp", ...cluster])).stdout, (await machine.orange(["mcp", "--help"])).stdout];
		await machine.install("claude");
		await machine.install("codex");
		await machine.install("code");
		await machine.write("home/.cursor/mcp.json", "{}");
		outputs.push((await machine.orange(["mcp", "--print", ...cluster])).stdout);
		const lines = outputs.flatMap((output) => output.split("\n"));
		assert.deepEqual(lines.filter((line) => line.length > 100), []);
		// A shell reads the wrapped VS Code command as the same two arguments.
		const start = lines.indexOf("  code --add-mcp \\");
		assert.notEqual(start, -1, outputs.join("\n"));
		const pasted = lines.slice(start, start + 2).join("\n").replace(/^ {2}code /, "printf '%s\\n' ");
		assert.equal(
			execFileSync("/bin/sh", ["-c", pasted], { encoding: "utf8" }),
			`--add-mcp\n{"name":"rivet","type":"http","url":"${url}?cluster=production-us-east-1"}\n`,
		);
		// A cluster with a quote or a `!` still pastes as the same arguments.
		const quoted = (await machine.orange(["mcp", "--print", "--cluster", "o'neil!"])).stdout;
		const pinned = `${url}?cluster=${encodeURIComponent("o'neil!")}`;
		const commands = quoted.replace(/ \\\n {4}/g, " ").split("\n").filter((line) => /^ {2}(claude|codex|code) /.test(line));
		assert.deepEqual(
			commands.map((line) => execFileSync("/bin/sh", ["-c", line.replace(/^ {2}\S+ /, "printf '%s\\n' ")], { encoding: "utf8" })),
			[
				`${claudeArgs(pinned).join("\n")}\n`,
				`${codexArgs(pinned).join("\n")}\n`,
				`--add-mcp\n${JSON.stringify({ name: "rivet", type: "http", url: pinned })}\n`,
			],
		);
	});
});

test("orange mcp rejects an unknown flag, and --yes with --json, with exit 2", async () => {
	await withMachine(async (machine) => {
		const run = await machine.orange(["mcp", "--bogus"]);
		assert.equal(run.code, 2);
		assert.match(run.stderr, /Run `orange mcp --help`/);
		const json = await machine.orange(["mcp", "--json", "--yes"]);
		assert.equal(json.code, 2);
		assert.equal(JSON.parse(json.stdout).type, "failure");
	});
});
