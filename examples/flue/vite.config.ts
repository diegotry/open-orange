import { cloudflare } from "@cloudflare/vite-plugin";
import { flue, flueWorkerConfig } from "@flue/vite";
import { defineConfig } from "vite";

// flue() comes first: it writes the Worker entry and the configuration that cloudflare() builds.
export default defineConfig({
	plugins: [flue(), cloudflare({ config: flueWorkerConfig() })],
});
