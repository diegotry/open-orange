import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import { copyProject, repositoryRoot, startOrangeDev } from "../harness/orange-dev.js";

// After ctx.abort(), RivetKit can route a call to the aborted generation until the actor stops.
// The race needs many rounds to show, so this test runs them in batches against one runtime. Each
// batch uses its own objects, so the batches run at the same time.
test(
	"Durable Object calls around ctx.abort() fail with its error, fail as retryable, or reach a new instance",
	{ timeout: 600_000 },
	async () => {
		const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "abort-race"));
		const dev = await startOrangeDev(project.directory);
		try {
			const outcomes: Record<string, number> = {};
			const batches = await Promise.all(
				Array.from({ length: 8 }, async (_, batch) => {
					const response = await fetch(`${dev.origin}/?rounds=20&tag=${batch}`);
					assert.equal(response.status, 200, `${await response.clone().text()}\n${dev.output()}`);
					return (await response.json()) as Record<string, number>;
				}),
			);
			for (const batch of batches) {
				for (const [outcome, count] of Object.entries(batch)) {
					outcomes[outcome] = (outcomes[outcome] ?? 0) + count;
				}
			}
			// A call that overlaps the abort can also lose its connection when RivetKit stops the
			// aborted actor mid-response. It fails as on Cloudflare, with a different error.
			const lostConnection = (outcome: string): boolean =>
				/^error: (terminated|fetch failed)\b/.test(outcome);
			// A call sent while the aborted actor stops, during the round or right after it, may already
			// have run, and Rivet's answer does not say. It is not sent again: it fails as retryable, as
			// a call that lost its connection to the object does on Cloudflare.
			const objectStopped = (outcome: string): boolean =>
				/^(after abort: )?error: RPC request failed: \d{3} [A-Za-z ]+ \((guard\.actor_stopped_while_waiting|actor\.stopping|actor\.dropped_reply)\) \[retryable\]$/.test(
					outcome,
				);
			const unexpected = Object.keys(outcomes).filter(
				(outcome) =>
					outcome !== "ok" &&
					outcome !== "aborted" &&
					outcome !== "after abort: ok" &&
					!lostConnection(outcome) &&
					!objectStopped(outcome),
			);
			assert.deepEqual(unexpected, [], JSON.stringify(outcomes));
			// Every call after a round reaches a new instance or fails as retryable.
			const afterAbort = Object.entries(outcomes)
				.filter(([outcome]) => outcome.startsWith("after abort: "))
				.reduce((sum, [, count]) => sum + count, 0);
			assert.equal(afterAbort, 160, JSON.stringify(outcomes));
		} finally {
			try {
				await dev.close();
			} finally {
				await project.dispose();
			}
		}
	},
);
