# CLI architecture

Status: in progress. `deploy` runs on this architecture; the other commands are wrapped as they were.
Last updated: 2026-12-02

## Goal

Every Orange command is a small parser in front of a typed program. The program runs on
services that a test, a CI job, or another tool can replace, and it never writes to the terminal
or exits the process itself. The CLI picks the output format and the exit code.

## Layout

| Path | Owns |
| --- | --- |
| `src/bin.ts` | The command table, the landing screen, root help, and the process exit. |
| `src/services/credentials.ts` | `Credentials`: which cluster, organization, Cloud API, and token a command acts with. |
| `src/services/rivet-cloud.ts` | `RivetCloud`: the Rivet Cloud API client, its retries, and the image upload. |
| `src/services/worker-config.ts` | `WorkerConfig`: the Worker's resolved configuration. |
| `src/services/image-builder.ts` | `ImageBuilder`: the Docker preflight, `docker build`, and `docker image save`. |
| `src/services/output.ts` | `Output`: typed events, rendered for people or printed as JSON Lines. |
| `src/services/errors.ts` | The typed errors and the exit code of each. |
| `src/deploy/deploy.ts` | The deploy program: options in, events out, a result or a typed error. |
| `src/commands/deploy.ts` | `orange deploy`: arguments to options, help, and the human renderer of deploy events. |

Services use `Context.Service` and `Layer`, and their methods use `Effect.fn("Service.method")`.

- `Credentials` looks up the token in this order: `--token`, `RIVET_CLOUD_TOKEN`, the `orange login`
  session, then the token in `~/.rivet/credentials`. It reads `RIVET_CLOUD_TOKEN`, `RIVET_CLUSTER`,
  and `RIVET_ORG` through `Config`, so a `ConfigProvider` can replace the environment. A
  replacement that leaves a variable out has no value for it: `process.env` is not read. Each CLI
  command reads a snapshot of `process.env` taken when it starts (`runCommand`), because Effect's
  default provider keeps its first snapshot for the whole process. The
  session and link files stay in `src/commands/rivet-account.ts`, which the account commands share.
- `RivetCloud` sends each GET and PUT up to 3 times when the connection drops or the API answers
  408, 429, or 5xx, 1 s and then 3 s apart (`Schedule`). It never repeats a POST: a POST can reach
  Rivet Cloud and lose only its answer. The image upload has the same retry policy.
  `src/commands/rivet-cloud-api.ts` is the Promise form of this client for `d1 --remote` and `link`.
- `WorkerConfig` wraps `src/config/load-wrangler.ts`. Another configuration format, such as
  Cloudflare's `cloudflare.config.ts`, plugs in here as a second layer.
- `ImageBuilder.preflight` checks that `docker` is on `PATH` and that its daemon answers. A deploy
  runs it after the reads that check the token, cluster, region, and secrets, and before it
  writes, registers, or uploads a build. So a wrong token still names the token on a machine
  without Docker. `--dry-run` and `--build <id>` do not need Docker, so they skip it.

## Command table

`src/bin.ts` holds one table of `{ name, orangeOnly, help, run }`. `name` is a command path, such as
`deploy` or `d1 migrations apply`. An `orangeOnly` command is found by its first argument; any
other is found through the generated Wrangler registry (`src/command-registry.ts`), so a command
without `help` prints Wrangler's help, as the conformance check requires. Arguments stay on
`node:util` `parseArgs`. `effect/cli` is not used, because Orange's help for Wrangler commands
must stay identical to Wrangler's.

`help` and `run` import their command module when they are called. The build splits the CLI
into chunks, so `orange --version` and `orange <command> --help` do not load Effect or the
modules of other commands. The build lists its CLI files in `cli-files.json` in the output
directory, and the next build removes only the listed files that it no longer writes. Other
files in the directory stay. The list is written to a new file and renamed into place, and a
build refuses a `cli-files.json` that is a symlink.

## Output contract

- Human output is unchanged: results on stdout, warnings and errors on stderr, a spinner on an
  interactive stderr. Docker and `build.command` output goes to stderr.
- `--json` prints one JSON object per line on stdout. Each has a `type`, and its other fields are
  camelCase, as in `orange doctor --json`. stdout holds nothing else; Docker output stays on stderr.
- The last line is the result (`deployed` or `dry_run`) or `{"type":"failure","message","hint"}`.
  `hint` is set for invalid arguments.
- Deploy events: `warning`, `start`, `image_build`, `upload`, `upload_retry`, `prepare`,
  `build_ready`, `secret`, `unpin`, `rollout`, then `deployed` with `reference`, `buildId`,
  `cluster`, `region`, `pool`, and `url`. With `--build <id>`, `reference` is the image that
  Rivet Cloud reports for the build, and it is unset when Rivet Cloud reports none.
- `upload_retry` means that the upload is sent again. A storage refusal that is not transient,
  such as HTTP 400, fails the deploy without one.
- `Output.progress` is synchronous, because the upload calls it from its file stream.

## Errors and exit codes

| Error | Exit | Issue-report line |
| --- | --- | --- |
| None | 0 | No |
| `UsageError`: an unknown flag or an invalid argument | 2 | No |
| `CredentialsError`, `WorkerConfigError`, `DockerError`, `RivetCloudError`, `DeployError` | 1 | Only when `reportable` |
| A defect: any other thrown error | 1 | Yes |

The issue-report line goes to stderr with and without `--json`, and its link holds the failure
message. With `--json` that message is on stdout, so `runCommand` records it for the line with
`recordFailure`. stdout stays JSON Lines only.

`exitCodeFor` in `src/services/errors.ts` is the one map. `reportable` marks a failure that may be
an Orange or Rivet Cloud bug, such as an HTTP 5xx or a build that failed with a platform fault,
and keeps the issue-report line of `src/cli/issue-report.ts`. Values from the flag and
environment checks (`--var`, `--secret`, `--secrets-file`) are `DeployError`, exit 1, as before.

## Spans

Each `Effect.fn` name is a span, such as `RivetCloud.listRegions` or `Deploy.run`. Without a tracer
they cost nothing. A tracer layer, such as an OpenTelemetry exporter, records them with no change
to the commands.

## Out of scope

- Porting the other commands. Next, in this order: the account commands (`login`, `link`,
  `whoami`), `d1 --remote`, `doctor`, then `migrate`, `serve`, and `dev`. Each port moves its
  `ExpectedFailure`s to typed errors.
- Wiring a tracer or exporter.
- Rewriting `load-wrangler.ts` or the generated command registry.
