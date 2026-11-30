import { bindings, defineConfig, exports, triggers } from "cf/config";

import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
	worker: {
		name: "cloudflare-config",
		entrypoint,
		compatibilityDate: "2026-08-24",
		compatibilityFlags: ["nodejs_compat"],
		env: {
			GREETING: bindings.text(mode === "staging" ? "hello from staging" : "hello"),
			FEATURES: bindings.json({ search: true }),
			API_KEY: bindings.secret(),
			CACHE: bindings.kv({ id: "cloudflare-config-cache" }),
			DB: bindings.d1({ name: "cloudflare-config-db" }),
			BUCKET: bindings.r2({ name: "cloudflare-config-bucket" }),
			COUNTER: bindings.durableObject({ worker: "cloudflare-config", exportName: "Counter" }),
			SELF: bindings.worker({ worker: "cloudflare-config" }),
		},
		exports: {
			Counter: exports.durableObject({ storage: "sqlite" }),
		},
		triggers: [triggers.scheduled({ schedule: "0 * * * *" })],
	},
}));
