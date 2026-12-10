import assert from "node:assert/strict";
import test from "node:test";

import type { RivetActorHandle } from "../../internal/rivetkit.js";
import { fetchAdmittedDurableObjectCall } from "./admission.js";

function handleAnswering(answers: Response[], sent: Request[]): RivetActorHandle {
	return {
		action: async () => undefined,
		fetch: async (request) => {
			sent.push(request);
			const answer = answers.shift();
			assert.ok(answer !== undefined, "the test handle ran out of answers");
			return answer;
		},
		webSocket: async () => {
			throw new Error("not used");
		},
	};
}

const notAdmitted = () =>
	new Response(null, { headers: { "x-rivet-error": "envoy.actor_not_found" }, status: 503 });

test("a bodyless call is sent again as the same request after an admission rejection", async () => {
	const sent: Request[] = [];
	const request = new Request("http://actor/fetch");
	const response = await fetchAdmittedDurableObjectCall(
		handleAnswering([notAdmitted(), new Response("ok")], sent),
		request,
	);

	assert.equal(await response.text(), "ok");
	assert.equal(sent.length, 2);
	assert.equal(sent[0], request);
	assert.equal(sent[1], request);
});

test("a call with a body is sent again as a fresh copy with the whole body", async () => {
	const sent: Request[] = [];
	const request = new Request("http://actor/fetch", { body: "payload", method: "POST" });
	const response = await fetchAdmittedDurableObjectCall(
		handleAnswering([notAdmitted(), new Response("ok")], sent),
		request,
	);

	assert.equal(await response.text(), "ok");
	assert.equal(sent.length, 2);
	assert.notEqual(sent[0], sent[1]);
	assert.equal(await sent[0]?.text(), "payload");
	assert.equal(await sent[1]?.text(), "payload");
});
