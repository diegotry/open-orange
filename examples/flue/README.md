# Flue

A [Flue](https://flueframework.com) agent built for Cloudflare, running on
OpenOrange. It is Flue's own Cloudflare hello world: one translator agent, a
Hono route map, and the `flue()` and `cloudflare()` Vite plugins. It has no
OpenOrange imports.

## What it shows

- Flue's Cloudflare target: each agent is a SQLite Durable Object, which
  OpenOrange runs as a Rivet Actor.
- `vite build`, then `open-orange dev` with no `--config`. OpenOrange follows
  `.wrangler/deploy/config.json` to the built Worker in `dist/`, as
  `wrangler dev` does.
- Conversations survive a restart and a rebuild. Local state stays in the
  project directory, not in `dist/`.
- A `cloudflare/...` model on the Workers AI binding, with no API key.

## Choose a model provider

The agent uses `cloudflare/@cf/moonshotai/kimi-k2.6`. OpenOrange sends Workers
AI calls to an OpenAI-compatible provider. Put the settings in `.dev.vars` in
this directory:

```dotenv
OPENROUTER_API_KEY=sk-or-...
```

Or a local server, with no key:

```dotenv
ORANGE_AI_BASE_URL=http://127.0.0.1:11434/v1
ORANGE_AI_MODELS={"@cf/moonshotai/kimi-k2.6":{"model":"llama3.1:8b","task":"text","shape":"openai"}}
```

Flue reads OpenAI chat completion chunks, so a mapping for a Flue agent needs
`"shape":"openai"`. See [Workers AI](../workers-ai) for every setting.

To use a provider's own API instead, change the model to one such as
`anthropic/claude-sonnet-4-6` and set `ANTHROPIC_API_KEY` in `.dev.vars`.
Flue calls that provider with `fetch()`, and Workers AI is not used.

## Run it

From this directory:

```sh
pnpm build                 # vite build: writes dist/ and .wrangler/deploy/config.json
pnpm open-orange dev       # open-orange at http://localhost:8787
```

Run `pnpm build` again after you change the agent, then restart
`open-orange dev`. `pnpm dev` runs the same agent on workerd through Vite,
where Workers AI calls Cloudflare and needs a Cloudflare login.

## Try it

```sh
# Send a message. The answer is 202 with the stream URL.
curl localhost:8787/agents/translator/demo -H 'content-type: application/json' \
  -d '{"kind":"user","body":"Translate to French: Hello world"}'

# Read the conversation
curl localhost:8787/agents/translator/demo

# Follow live updates as Server-Sent Events, from the offset in the 202 answer
curl -N 'localhost:8787/agents/translator/demo?view=updates&live=sse&offset=<offset>'
```

## Add an agent

Each agent is three changes, as on Cloudflare: a `"use agent"` file in
`src/agents/`, an `app.route(...)` line in `src/app.ts`, and a migration in
`wrangler.jsonc` that adds its class, such as `FlueAssistantAgent` for an
`Assistant` agent.

## Deploy

```sh
pnpm build
pnpm open-orange deploy
```

`open-orange deploy` finds the built Worker the same way `open-orange dev`
does. The build output must be inside this directory.
