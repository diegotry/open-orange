// waitUntil() imported from cloudflare:workers registers work on the event that is running, for
// code that has no ctx at hand. workerd adds it to the current IoContext, so a Durable Object's
// fetch(), RPC methods and alarm() accept it, and so does a Worker that an object calls through a
// service binding. Each test checks that the work runs to its end after the event returned.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/workers-module.c%2B%2B#L55-L59
import assert from 'node:assert';
import { DurableObject, WorkerEntrypoint, waitUntil } from 'cloudflare:workers';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Module scope has no running event.
let moduleScopeError;
try {
  waitUntil(Promise.resolve());
} catch (error) {
  moduleScopeError = error;
}

const object = (env, name) => env.ns.get(env.ns.idFromName(name));

// Registers work that records `key` in the log object after the event that called it returned.
function recordLater(env, key) {
  waitUntil(
    (async () => {
      await sleep(100);
      await object(env, 'log').record(key);
    })()
  );
}

export class TestDurableObject extends DurableObject {
  async fetch(request) {
    recordLater(this.env, new URL(request.url).pathname.slice(1));
    return new Response('ok');
  }

  async rpc(key) {
    recordLater(this.env, key);
    return 'ok';
  }

  async armAlarm(key) {
    await this.ctx.storage.put('alarmKey', key);
    await this.ctx.storage.setAlarm(Date.now() + 50);
  }

  async alarm() {
    recordLater(this.env, await this.ctx.storage.get('alarmKey'));
  }

  async callCallee(key) {
    return this.env.CALLEE.work(key);
  }

  async record(key) {
    await this.ctx.storage.put(key, true);
  }

  async recorded(key) {
    return (await this.ctx.storage.get(key)) === true;
  }
}

export class Callee extends WorkerEntrypoint {
  work(key) {
    recordLater(this.env, key);
    return 'ok';
  }
}

async function assertRecorded(env, key) {
  // Polling because the work ends after the call that registered it returned.
  for (let i = 0; i < 100; i++) {
    if (await object(env, 'log').recorded(key)) return;
    await sleep(20);
  }
  assert.fail(`the waitUntil() work registered for ${key} did not run`);
}

export const moduleScopeThrows = {
  test() {
    assert.ok(moduleScopeError instanceof Error);
  },
};

export const durableObjectFetch = {
  async test(ctrl, env) {
    const response = await object(env, 'fetch').fetch('https://object/fetch');
    assert.strictEqual(await response.text(), 'ok');
    await assertRecorded(env, 'fetch');
  },
};

export const durableObjectRpcMethod = {
  async test(ctrl, env) {
    assert.strictEqual(await object(env, 'rpc').rpc('rpc'), 'ok');
    await assertRecorded(env, 'rpc');
  },
};

export const durableObjectAlarm = {
  async test(ctrl, env) {
    await object(env, 'alarm').armAlarm('alarm');
    await assertRecorded(env, 'alarm');
  },
};

export const workerCalledFromDurableObject = {
  async test(ctrl, env) {
    assert.strictEqual(await object(env, 'caller').callCallee('callee'), 'ok');
    await assertRecorded(env, 'callee');
  },
};
