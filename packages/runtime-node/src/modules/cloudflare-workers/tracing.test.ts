import assert from "node:assert/strict";
import { test } from "node:test";

import { createExecutionContext, runInExecutionContext } from "../../context.js";

test("ctx.tracing.getActiveSpan() follows the span that runs the code, across awaits", async () => {
	const { context } = createExecutionContext({ props: undefined });
	const { tracing } = context;

	assert.equal(tracing.getActiveSpan(), undefined, "no span outside an event");

	await runInExecutionContext(context, async () => {
		const eventSpan = tracing.getActiveSpan();
		assert.ok(eventSpan instanceof tracing.Span);
		assert.equal(tracing.getActiveSpan(), eventSpan, "the event keeps one span");

		await tracing.enterSpan("outer", async (outer) => {
			await Promise.resolve();
			assert.equal(tracing.getActiveSpan(), outer);
			const detached = tracing.startSpan("detached");
			const result = tracing.withActiveSpan(detached, (a: number, b: number) => {
				assert.equal(tracing.getActiveSpan(), detached);
				return a + b;
			}, 1, 2);
			assert.equal(result, 3);
			assert.equal(tracing.getActiveSpan(), outer, "withActiveSpan restores the span");
		});

		assert.equal(tracing.getActiveSpan(), eventSpan);
	});
});

test("an untraced span drops names, statuses, and links, has null IDs, and rejects a bad status code", () => {
	const { context } = createExecutionContext({ props: undefined });
	const span = context.tracing.startSpan("work");

	assert.equal(span.updateName("renamed").setStatus({ code: "error", message: "x" }).addLinks([]), span);
	assert.deepEqual(span.spanContext(), {
		spanId: "0000000000000000",
		traceFlags: 0,
		traceId: "00000000000000000000000000000000",
	});
	assert.throws(
		// @ts-expect-error: "failed" is not a status code.
		() => span.setStatus({ code: "failed" }),
		{ message: "Span status code must be 'unset', 'ok', or 'error'.", name: "TypeError" },
	);
	assert.throws(
		// @ts-expect-error: a plain object is not a Span.
		() => context.tracing.withActiveSpan({}, () => 1),
		TypeError,
	);
});
