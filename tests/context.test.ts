import assert from "node:assert/strict";
import test from "node:test";
import { launchPlan, presets, type Events } from "../src/context.ts";

const model = "fixture/worker";
const cwd = process.cwd();
const plan = { fingerprint: "verified", extensions: ["worker.ts"] };

function launch(selected?: string, ...responses: unknown[]) {
  const events: Events = {
    emit(channel, payload) {
      assert.equal(channel, "pi-context:launch-v2");
      const { reply, ...data } = payload as { reply(result: Promise<unknown>): void };
      assert.deepEqual(data, { preset: selected ?? "Default", model, cwd });
      for (const response of responses) reply(Promise.resolve(response));
    },
  };
  return launchPlan(events, model, cwd, new AbortController().signal, selected);
}

test("unset and Default follow the model or allow normal discovery", async () => {
  for (const selected of [undefined, "Default"]) {
    assert.deepEqual(await launch(selected, plan), { ...plan, preset: "Default" });
    assert.equal(await launch(selected), undefined);
    assert.equal(await launch(selected, undefined), undefined);
  }
});

test("named presets require a matching launch plan", async () => {
  const preset = "Local · Worker";
  assert.deepEqual(await launch(preset, plan), { ...plan, preset });
  await assert.rejects(launch(preset), /Cannot load Pi Context preset "Local · Worker"/);
  await assert.rejects(launch(preset, undefined), /Cannot load Pi Context preset "Local · Worker"/);
});

test("an unresolved named launch cannot fall back to Default on cancellation", async () => {
  const controller = new AbortController();
  const pending = launchPlan({
    emit(channel, payload) {
      assert.equal(channel, "pi-context:launch-v2");
      (payload as { reply(value: Promise<never>): void }).reply(new Promise(() => {}));
    },
  }, model, cwd, controller.signal, "Worker");
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("failed, incomplete and duplicate replies block even Default", async () => {
  await assert.rejects(launch(undefined, Promise.reject(new Error("lookup failed"))), /lookup failed/);
  await assert.rejects(launch(undefined, {}), /fingerprint/);
  await assert.rejects(launch(undefined, undefined, undefined), /Multiple Pi Context replies/);
  await assert.rejects(presets({
    emit(channel, payload) {
      assert.equal(channel, "pi-context:presets-v1");
      const { reply } = payload as { reply(result: Promise<string[]>): void };
      reply(Promise.resolve(["Default"]));
      reply(Promise.reject(new Error("lookup failed")));
    },
  })!, /Multiple Pi Context replies/);
});
