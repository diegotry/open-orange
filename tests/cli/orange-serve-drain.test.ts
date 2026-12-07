import assert from "node:assert/strict";
import { Agent, get } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { freePort } from "../harness/free-port.js";
import { copyProject, openWebSocket, repositoryRoot, waitFor, withDeadline, type ClientWebSocket, type TemporaryProject } from "../harness/orange-dev.js";
import { exited, startServe, startStandaloneEngine, type RunningServe } from "../harness/orange-serve.js";

type Outcome = { at: number; port: number } & ({ body: string; status: number } | { error: string });

// One request on a new connection, as a load balancer sends it.
function request(port: number, path: string): Promise<Outcome> {
	return new Promise((resolveOutcome) => {
		const sent = get({ agent: false, host: "127.0.0.1", path, port }, (response) => {
			let body = "";
			response.setEncoding("utf8");
			response.on("data", (chunk: string) => (body += chunk));
			response.on("end", () => resolveOutcome({ at: Date.now(), body, port, status: response.statusCode ?? 0 }));
			response.on("error", (error) => resolveOutcome({ at: Date.now(), error: String(error), port }));
		});
		sent.on("error", (error: NodeJS.ErrnoException) => resolveOutcome({ at: Date.now(), error: error.code ?? String(error), port }));
	});
}

async function stop(serve: RunningServe | undefined): Promise<void> {
	if (serve === undefined || serve.child.exitCode !== null || serve.child.signalCode !== null) return;
	const exit = exited(serve.child);
	serve.child.kill("SIGTERM");
	await withDeadline(exit, "orange serve stop", 60_000).catch(() => serve.child.kill("SIGKILL"));
}

// A rolling restart: a load balancer sends traffic to the runners that pass the readiness check,
// and one runner gets SIGTERM while it hosts the objects.
test("a runner that gets SIGTERM fails its readiness check at once, finishes its requests, moves its objects, and exits", { timeout: 240_000 }, async () => {
	const engine = await startStandaloneEngine();
	const projects: TemporaryProject[] = [];
	let stopping: RunningServe | undefined;
	let staying: RunningServe | undefined;
	let balancing = true;
	const background: Promise<void>[] = [];
	try {
		for (let index = 0; index < 2; index += 1) {
			projects.push(await copyProject(join(repositoryRoot, "tests", "fixtures", "serve-drain")));
		}
		const [port, otherPort] = [await freePort(), await freePort()];
		stopping = await startServe(projects[0]!.directory, engine.endpoint, port);
		const runner = stopping;
		const ready = await request(port, "/cdn-cgi/orange/ready");
		assert.ok("status" in ready, JSON.stringify(ready));
		assert.deepEqual([ready.status, ready.body], [200, "ready\n"]);
		// The objects start on the only runner, which then stops.
		const names = ["slow", ...Array.from({ length: 4 }, (_, index) => `load-${index}`)];
		for (const name of names) {
			const warm = await request(port, `/?name=${name}`);
			assert.ok("status" in warm && warm.status === 200, `${JSON.stringify(warm)}\n${runner.output()}`);
		}
		staying = await startServe(projects[1]!.directory, engine.endpoint, otherPort);

		// The load balancer checks the runner's readiness every 250 ms.
		let runnerReady = true;
		let failedCheck: Outcome | undefined;
		background.push(
			(async () => {
				while (balancing && failedCheck === undefined) {
					const check = await request(port, "/cdn-cgi/orange/ready");
					if (!("status" in check) || check.status !== 200) {
						runnerReady = false;
						failedCheck = check;
					}
					await delay(250);
				}
			})(),
		);
		const outcomes: Outcome[] = [];
		for (let client = 0; client < 2; client += 1) {
			background.push(
				(async () => {
					for (let index = 0; balancing; index += 1) {
						outcomes.push(await request(runnerReady ? port : otherPort, `/?name=${names[1 + (index % 4)]}`));
					}
				})(),
			);
		}
		// The body's first line arrives before the object call, so the request is in flight.
		const slow = await new Promise<{ body: Promise<string> }>((resolveSlow, rejectSlow) => {
			get({ agent: false, host: "127.0.0.1", path: "/slow?name=slow&ms=4000", port }, (response) => {
				let body = "";
				response.setEncoding("utf8");
				const ended = new Promise<string>((resolveBody, rejectBody) => {
					response.on("end", () => resolveBody(body));
					response.on("error", rejectBody);
				});
				response.once("data", () => resolveSlow({ body: ended }));
				response.on("data", (chunk: string) => (body += chunk));
			}).on("error", rejectSlow);
		});

		const exit = exited(runner.child);
		const signalledAt = Date.now();
		runner.child.kill("SIGTERM");

		// The object call of the request in flight ran after SIGTERM, and reached the object.
		const body = await withDeadline(slow.body, "the in-flight request", 30_000);
		assert.match(body, /^started\n\d+\n$/, `${body}\n${runner.output()}`);
		const code = await withDeadline(exit, "the runner's exit after SIGTERM", 60_000);
		const exitedAfterMs = Date.now() - signalledAt;
		balancing = false;
		await Promise.all(background);

		assert.ok(failedCheck !== undefined && "status" in failedCheck, `the readiness check never answered 503: ${JSON.stringify(failedCheck)}\n${runner.output()}`);
		assert.equal(failedCheck.status, 503);
		assert.ok(failedCheck.at - signalledAt < 5_000, `the readiness check failed ${failedCheck.at - signalledAt} ms after SIGTERM`);
		assert.equal(code, 0, `the runner did not drain before its deadline\n${runner.output()}`);
		assert.ok(exitedAfterMs < 55_000, `the runner exited ${exitedAfterMs} ms after SIGTERM`);
		assert.doesNotMatch(runner.output(), /runtime stopped/);
		// Every request succeeded, on either runner.
		const failed = outcomes.filter((outcome) => !("status" in outcome) || outcome.status !== 200);
		assert.deepEqual(failed, [], `${runner.output()}\n${staying.output()}`);
		assert.ok(outcomes.some((outcome) => outcome.port === otherPort), "the load never moved to the other runner");

		// The runner that stays serves the object that the stopped runner called last.
		const after = await request(otherPort, "/?name=slow");
		assert.ok("status" in after && after.status === 200, JSON.stringify(after));
		assert.equal(JSON.parse(after.body).count, Number(body.split("\n")[1]) + 1);
	} finally {
		balancing = false;
		await Promise.all(background);
		await stop(stopping);
		await stop(staying);
		for (const project of projects) await project.dispose();
		await engine.stop();
	}
});

// The other half of a rolling restart: a runner that stays calls the objects of the runner that
// stops, and its calls are in flight when that runner gets SIGTERM.
test("calls in flight from another runner to the objects of a runner that gets SIGTERM succeed and run once", { timeout: 240_000 }, async () => {
	const engine = await startStandaloneEngine();
	const projects: TemporaryProject[] = [];
	let stopping: RunningServe | undefined;
	let staying: RunningServe | undefined;
	let calling = true;
	const background: Promise<void>[] = [];
	try {
		for (let index = 0; index < 2; index += 1) {
			projects.push(await copyProject(join(repositoryRoot, "tests", "fixtures", "serve-drain")));
		}
		const [port, otherPort] = [await freePort(), await freePort()];
		stopping = await startServe(projects[0]!.directory, engine.endpoint, port);
		const runner = stopping;
		// The objects start on the only runner, which then stops.
		const names = Array.from({ length: 4 }, (_, index) => `calls-${index}`);
		for (const name of names) {
			const warm = await request(port, `/run?name=${name}&id=warm`);
			assert.ok("status" in warm && warm.status === 200, `${JSON.stringify(warm)}\n${runner.output()}`);
		}
		staying = await startServe(projects[1]!.directory, engine.endpoint, otherPort);
		const caller = staying;

		// Each client calls one object on the stopping runner, through the runner that stays, with a
		// method that takes 300 ms, so a call is in flight at any moment.
		const sent: { id: string; name: string; outcome: Outcome }[] = [];
		let callsAfterStop = 0;
		let signalled = false;
		for (const name of names) {
			background.push(
				(async () => {
					for (let index = 0; calling; index += 1) {
						const id = `${name}-${index}`;
						const outcome = await request(otherPort, `/run?name=${name}&id=${id}&ms=300`);
						sent.push({ id, name, outcome });
						if (signalled) callsAfterStop += 1;
					}
				})(),
			);
		}
		// The calls run for 2 s before the stop, which the test is about, so they are steady.
		await delay(2_000);

		const exit = exited(runner.child);
		runner.child.kill("SIGTERM");
		signalled = true;
		const code = await withDeadline(exit, "the runner's exit after SIGTERM", 60_000);
		// Calls go on for the time it takes the objects to start on the runner that stays.
		await waitFor("calls after the stop", () => callsAfterStop >= 40, 30_000);
		calling = false;
		await Promise.all(background);

		assert.equal(code, 0, `the runner did not drain before its deadline\n${runner.output()}`);
		const failed = sent.filter(({ outcome }) => !("status" in outcome) || outcome.status !== 200);
		assert.deepEqual(failed, [], `${runner.output()}\n${caller.output()}`);
		// Every call ran exactly once.
		for (const name of names) {
			const runs = await request(otherPort, `/runs?name=${name}`);
			assert.ok("status" in runs && runs.status === 200, JSON.stringify(runs));
			const counted = JSON.parse(runs.body) as Record<string, number>;
			const ranOtherThanOnce = sent
				.filter((call) => call.name === name && counted[`run:${call.id}`] !== 1)
				.map((call) => ({ id: call.id, runs: counted[`run:${call.id}`] }));
			assert.deepEqual(ranOtherThanOnce, [], name);
		}
	} finally {
		calling = false;
		await Promise.all(background);
		await stop(stopping);
		await stop(staying);
		for (const project of projects) await project.dispose();
		await engine.stop();
	}
});

// A runner that no request reaches any more, such as one whose traffic the load balancer has
// already moved. It still holds an open WebSocket, whose upgrade event writes to an object later.
test("an idle runner answers the readiness checks after SIGTERM, closes kept-alive connections, and finishes a WebSocket upgrade's waitUntil() work", { timeout: 240_000 }, async () => {
	const engine = await startStandaloneEngine();
	const projects: TemporaryProject[] = [];
	let stopping: RunningServe | undefined;
	let staying: RunningServe | undefined;
	let socket: ClientWebSocket | undefined;
	const agent = new Agent({ keepAlive: true });
	try {
		for (let index = 0; index < 2; index += 1) {
			projects.push(await copyProject(join(repositoryRoot, "tests", "fixtures", "serve-drain")));
		}
		const [port, otherPort] = [await freePort(), await freePort()];
		stopping = await startServe(projects[0]!.directory, engine.endpoint, port);
		const runner = stopping;
		// The object starts on the only runner, which then stops.
		const warm = await request(port, "/?name=upgrade");
		assert.ok("status" in warm && warm.status === 200, `${JSON.stringify(warm)}\n${runner.output()}`);
		staying = await startServe(projects[1]!.directory, engine.endpoint, otherPort);
		// The upgrade's waitUntil() calls the object 20 s from now. The runner closes its port 10 s after
		// the last request, which the test sends about 3 s after SIGTERM, so the call comes after that.
		socket = await openWebSocket(`http://127.0.0.1:${port}/ws?name=upgrade&ms=20000`);

		const exit = exited(runner.child);
		const signalledAt = Date.now();
		runner.child.kill("SIGTERM");

		// The load balancer checks the runner's readiness every 250 ms, for the 3 s that the test is about.
		const checks: Outcome[] = [];
		while (Date.now() - signalledAt < 3_000) {
			checks.push(await request(port, "/cdn-cgi/orange/ready"));
			await delay(250);
		}
		// A check can come before the runner gets the stop signal from `orange serve`.
		const afterStop = checks.slice(checks.findIndex((check) => "status" in check && check.status === 503));
		assert.ok(
			checks.some((check) => "status" in check && check.status === 503) &&
				afterStop.every((check) => "status" in check && check.status === 503),
			`a readiness check after SIGTERM did not answer 503: ${JSON.stringify(checks)}\n${runner.output()}`,
		);

		// A request that the load balancer still sends here succeeds, and its connection closes,
		// although the Worker's response asks to keep it alive.
		const kept = await new Promise<{ body: string; closed: Promise<unknown>; connection: string | undefined; status: number }>(
			(resolveKept, rejectKept) => {
				get({ agent, host: "127.0.0.1", path: "/keep-alive", port }, (response) => {
					const closed = new Promise((resolveClosed) => response.socket.once("close", resolveClosed));
					let body = "";
					response.setEncoding("utf8");
					response.on("data", (chunk: string) => (body += chunk));
					response.on("end", () =>
						resolveKept({ body, closed, connection: response.headers.connection, status: response.statusCode ?? 0 }),
					);
				}).on("error", rejectKept);
			},
		);
		assert.deepEqual([kept.status, kept.body, kept.connection], [200, "ok\n", "close"], runner.output());
		await withDeadline(kept.closed, "the close of the kept-alive connection", 5_000);

		const code = await withDeadline(exit, "the runner's exit after SIGTERM", 60_000);
		assert.equal(code, 0, `the runner did not drain before its deadline\n${runner.output()}`);
		// The object call of the upgrade's waitUntil() ran before the runner exited, and reached the
		// object, which now runs on the runner that stays.
		const after = await request(otherPort, "/?name=upgrade");
		assert.ok("status" in after && after.status === 200, JSON.stringify(after));
		assert.equal(JSON.parse(after.body).count, 3, `${runner.output()}\n${staying.output()}`);
	} finally {
		socket?.terminate();
		agent.destroy();
		await stop(stopping);
		await stop(staying);
		for (const project of projects) await project.dispose();
		await engine.stop();
	}
});
