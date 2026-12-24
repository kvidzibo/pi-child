import assert from "node:assert/strict";
import test from "node:test";
import { launchPlan, type Events } from "../src/context.ts";

const model = "fixture/worker";
const cwd = process.cwd();
const plan = { fingerprint: "verified", extensions: ["worker.ts"] };
const assignment = "pi-context:assignment-v1";
const v1 = "pi-context:launch-v1";
const v2 = "pi-context:launch-v2";

function launch(responses: Record<string, () => unknown>, selected?: string) {
  const calls: [string, object][] = [];
  const events: Events = {
    emit(channel, payload) {
      const { reply, ...data } = payload as { reply(result: Promise<unknown>): void };
      calls.push([channel, data]);
      if (responses[channel]) reply(Promise.resolve().then(responses[channel]));
    },
  };
  return { calls, result: launchPlan(events, model, cwd, new AbortController().signal, selected) };
}

test("legacy names migrate at launch without editing; v2 wins over v1", async () => {
  const { calls, result } = launch({ [assignment]: () => "Worker", [v2]: () => plan, [v1]: () => plan });
  assert.deepEqual(await result, { ...plan, preset: "Worker" });
  assert.deepEqual(calls, [[assignment, { role: "pi-child", edit: false }], [v2, { preset: "Worker", model, cwd }]]);
  const fresh = launch({ [v2]: () => plan });
  assert.deepEqual(await fresh.result, { ...plan, preset: "Default" });
  assert.deepEqual(fresh.calls.at(-1), [v2, { preset: "Default", model, cwd }]);
  for (const preset of ["Default", "Local · Worker"]) {
    const local = launch({ [assignment]: () => "Stale", [v2]: () => plan }, preset);
    assert.deepEqual(await local.result, { ...plan, preset });
    assert.deepEqual(local.calls, [[v2, { preset, model, cwd }]]);
  }
});

test("only absent settings use old launchers; Default can run standalone", async () => {
  const old = { [assignment]: () => "Legacy", [v1]: () => plan };
  const { calls, result } = launch(old);
  assert.deepEqual(await result, { ...plan, preset: undefined });
  assert.deepEqual(calls.at(-1), [v1, { role: "pi-child", model, cwd }]);
  assert.equal(await launch({}).result, undefined);
  for (const responses of [{}, old, { ...old, [v2]: () => undefined }]) {
    const local = launch(responses, "Default");
    assert.equal(await local.result, undefined);
    assert.deepEqual(local.calls, [[v2, { preset: "Default", model, cwd }]]);
    await assert.rejects(launch(responses, "Missing").result, /Missing/);
  }
});

test("lookup and plan failures never retry via a less restrictive launcher", async () => {
  const fail = () => { throw new Error("lookup failed"); };
  await assert.rejects(launch({ [assignment]: fail, [v2]: () => plan }).result, /lookup failed/);
  await assert.rejects(launch({ [assignment]: () => "Worker", [v1]: () => undefined }).result, /Worker/);
  await assert.rejects(launch({ [v2]: fail, [v1]: () => plan }).result, /lookup failed/);
  await assert.rejects(launch({ [v2]: () => ({}), [v1]: () => plan }).result, /fingerprint/);
});
