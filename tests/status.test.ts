import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Manager } from "../src/manager.ts";
import { footer } from "../src/status.ts";

function setup(t: TestContext) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let status: string | undefined;
  const ui = {
    theme: { bold: (s: string) => s, fg: (_color: string, s: string) => s },
    setWidget() {},
    setStatus(_key: string, value?: string) { status = value?.replaceAll("\u2062", ""); },
  } as unknown as ExtensionUIContext;
  const manager = new Manager({ concurrency: 2, launches: 8, timeoutMinutes: 10 }, () => bar.paint());
  const bar = footer(ui, manager);
  t.after(() => bar.clear());
  return {
    manager, bar, status: () => status,
    advance(ms: number) {
      now += ms;
      bar.paint();
    },
  };
}

test("the footer shows live runtime, freezes on completion and survives new requests until disabled", async t => {
  const { manager, bar, status, advance } = setup(t);
  assert.equal(status(), "∴");
  const gate = Promise.withResolvers<void>();
  manager.submit("check", undefined, () => gate.promise);
  assert.match(status()!, /^∴ 0:00\s+1\/2$/);
  advance(62_900);
  assert.match(status()!, /^∴ 1:02\s+1\/2$/);
  manager.newRequest();
  advance(100);
  gate.resolve();
  await manager.collect(true);
  advance(5000);
  assert.match(status()!, /^∴ 1:03\s+✔ 1$/);
  manager.newRequest();
  assert.match(status()!, /^∴ 1:03\s+✔ 1$/);
  manager.submit("second", undefined, async () => { throw new Error("failed"); });
  assert.match(status()!, /^∴ #2 0:00\s+1\/2\s+✔ 1$/);
  advance(2000);
  await manager.collect(true);
  manager.newRequest();
  manager.newRequest();
  assert.match(status()!, /^∴ #2 0:02\s+✔ 1\s+✘ 1$/);
  bar.clear();
  assert.equal(status(), undefined);
});

test("the timer starts when a queued child gets a slot", async t => {
  const { manager, status, advance } = setup(t);
  manager.configure({ ...manager.limits, concurrency: 1 });
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  manager.submit("first", undefined, () => first.promise);
  manager.submit("second", undefined, () => second.promise);
  advance(8000);
  first.resolve();
  await manager.tasks[0].result;
  assert.match(status()!, /^∴ #2 0:00\s+1\/1\s+✔ 1$/);
  advance(2500);
  second.resolve();
  await manager.collect(true);
  assert.match(status()!, /^∴ #2 0:02\s+✔ 2$/);
});

test("time follows the oldest running child, then the last to finish", async t => {
  const { manager, status, advance } = setup(t);
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const third = Promise.withResolvers<void>();
  manager.submit("first", undefined, () => first.promise);
  advance(2000);
  manager.submit("second", undefined, () => second.promise);
  manager.submit("third", undefined, () => third.promise);
  advance(3000);
  assert.match(status()!, /^∴ #1 0:05\s+2\/2\s+◕ 1$/);

  first.resolve();
  await manager.tasks[0].result;
  assert.match(status()!, /^∴ #2 0:03\s+2\/2\s+✔ 1$/);
  advance(1000);
  third.resolve();
  await manager.tasks[2].result;
  assert.match(status()!, /^∴ #2 0:04\s+1\/2\s+✔ 2$/);
  advance(2000);
  second.reject(new Error("failed"));
  await manager.collect(true);
  advance(5000);
  assert.match(status()!, /^∴ #2 0:06\s+✔ 2\s+✘ 1$/);
});
