import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { defaultBar, type BarItem } from "../src/bar.ts";
import { Manager } from "../src/manager.ts";
import { footer } from "../src/status.ts";
import { UsageCounter } from "../src/usage.ts";

const gap = "\u00a0\u00a0";

function setup(t: TestContext, fg = (_color: string, s: string) => s) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let status: string | undefined;
  const ui = {
    theme: { bold: (s: string) => s, fg },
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

test("savings use signed totals across requests, the parent window and only finished children", async t => {
  const { manager, bar, status } = setup(t);
  const finish = Promise.withResolvers<void>();
  const first = manager.submit("explore", undefined, async (_, record, report) => {
    report({ tokens: 12000, contextWindow: 64000 }, { workTokens: 46000 });
    await finish.promise;
    record(Promise.resolve({ workTokens: 46000 }));
  });
  manager.accountParent(first, 100);
  await Promise.resolve();
  assert.doesNotMatch(status()!, /saved/);
  finish.resolve();
  await manager.collect(true);
  manager.accountParent(first, 200);
  const snapshot = await manager.snapshot();
  assert.equal(snapshot.tasks[0].estimatedContextSaved, 45700);
  assert.match(status()!, /≈45\.7k saved/);
  manager.newRequest();
  const second = manager.submit("lookup", undefined, async (_, record) => record(Promise.resolve({ workTokens: 0 })));
  await manager.collect(true);
  manager.accountParent(second, 100);
  const next = await manager.snapshot(1);
  assert.equal(next.tasks[0].estimatedContextSaved, -100);
  manager.restore(next, [snapshot, snapshot]);
  bar.setBar([{ id: "saved", format: "long" }]);
  assert.equal(status(), "≈45.6k parent tokens saved");
  bar.setWindow(256000);
  assert.equal(status(), "≈45.6k parent tokens saved (17.8%)");
  bar.setWindow(128000);
  assert.equal(status(), "≈45.6k parent tokens saved (35.6%)");
  manager.restore(next);
  bar.setBar([{ id: "saved", format: "short" }]);
  assert.equal(status(), "≈100 extra ⚠");
  for (const estimatedContextSaved of [0, -2000, null, "45", 1.5]) {
    manager.restore({ ...snapshot, tasks: [{ ...snapshot.tasks[0], estimatedContextSaved }] });
    bar.paint();
    assert.equal(status(), estimatedContextSaved === 0 ? "≈0 saved" : estimatedContextSaved === -2000 ? "≈2k extra" : undefined);
  }
});

test("cancellation before execution counts only the parent overhead, including queued tasks", async t => {
  const { manager, bar, status } = setup(t);
  bar.setBar([{ id: "saved", format: "short" }]);
  for (let i = 1; i <= 3; i++) {
    const id = manager.submit("stop", undefined, async () => assert.fail("must not start"));
    manager.accountParent(id, i * 10);
  }
  await manager.cancel("disabled");
  assert.equal(status(), "≈60 extra");
  const snapshot = await manager.snapshot();
  assert.equal(snapshot.tasks[2].elapsed, null);
  manager.restore(snapshot);
  bar.paint();
  assert.equal(status(), "≈60 extra");
});

test("live costs replace estimates and accumulate across requests, failures and branch restores", async t => {
  const { manager, bar, status } = setup(t);
  const finish = Promise.withResolvers<void>();
  manager.submit("one", undefined, async (_, record, report) => {
    report(undefined, { cost: 0.7 });
    report(undefined, { cost: 1.2836 });
    await finish.promise;
    record(Promise.resolve({ cost: 1.2836 }));
  });
  await Promise.resolve();
  assert.match(status()!, /^∴ ∴ 1\s+≈\$1\.284\s+0:00/);
  finish.resolve();
  await manager.collect(true);
  const first = await manager.snapshot();
  manager.newRequest();
  assert.match(status()!, /∴ 1\s+≈\$1\.284/);
  manager.submit("two", undefined, async (_, record) => {
    record(Promise.resolve({ cost: 0.3886 }));
    throw new Error("failure after usage");
  });
  await manager.collect(true);
  const second = await manager.snapshot(1);
  assert.match(status()!, /∴ 2\s+≈\$1\.672\s+#2/);
  manager.restore(second, [first, first]);
  bar.paint();
  assert.match(status()!, /∴ 2\s+≈\$1\.672\s+#2/);
  bar.setBar([{ id: "cost", format: "long" }]);
  assert.equal(status(), "≈$1.672 cost");
  manager.restore(first);
  bar.paint();
  assert.equal(status(), "≈$1.284 cost");
  manager.restore(undefined);
  bar.paint();
  assert.equal(status(), undefined);
});

test("an unconfirmed empty turn marks a live subtotal partial through completion and restore", async t => {
  const { manager, bar, status } = setup(t);
  bar.setBar([{ id: "cost", format: "short" }]);
  const readings: (string | undefined)[] = [];
  const finish = Promise.withResolvers<void>();
  manager.submit("mixed usage", undefined, async (_, record, report) => {
    const counter = new UsageCounter();
    function turn(input: number, total: number, totalFromProvider = false) {
      counter.add({
        type: "usage", id: String(readings.length), parentId: null, timestamp: "", kind: "test", provider: "test", model: "test",
        usage: { input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input,
          cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total, totalFromProvider } },
      });
      report(undefined, counter.price);
      readings.push(status());
    }
    turn(10, 0.25);
    turn(0, 0, true);
    turn(0, 0);
    await finish.promise;
    record(Promise.resolve(counter.price));
  });
  await Promise.resolve();
  assert.deepEqual(readings, ["≈$0.250", "≈$0.250", "≈$0.250 ⚠"]);
  finish.resolve();
  await manager.collect(true);
  const snapshot = await manager.snapshot();
  assert.equal(status(), "≈$0.250 ⚠");
  manager.restore(snapshot);
  bar.paint();
  assert.equal(status(), "≈$0.250 ⚠");
});

test("cancellation before run starts leaves the known branch total complete after restore", async t => {
  const { manager, bar, status } = setup(t);
  const abort = new AbortController();
  manager.submit("paid", undefined, async (_, record) => record(Promise.resolve({ cost: 1.284 })));
  await manager.collect(true);
  const id = manager.submit("cancelled", abort.signal, async () => assert.fail("cancelled before run"));
  manager.accountParent(id, 40);
  abort.abort();
  await manager.collect(true);
  const saved = await manager.snapshot();
  assert.equal(saved.tasks[1].cost, 0);
  manager.restore(saved);
  bar.paint();
  assert.match(status()!, /∴ 2\s+≈\$1\.284\s+≈40 extra ⚠\s+#2/);
});

test("a rejected preset stays failed without making the footer partial; unknown timeouts still do", async t => {
  const { manager, bar, status } = setup(t);
  bar.setBar([{ id: "cost", format: "short" }, { id: "failed", format: "short" }]);
  manager.submit("paid", undefined, async (_, record) => record(Promise.resolve({ cost: 0.25 })));
  manager.submit("rejected", undefined, async (_, record) => {
    record(Promise.resolve({ cost: 0 }));
    throw new Error("Child preset changed");
  });
  await manager.collect(true);
  const first = await manager.snapshot();
  assert.equal(status(), "≈$0.250" + gap + "✘ 1");
  manager.restore(first);
  bar.paint();
  assert.equal(status(), "≈$0.250" + gap + "✘ 1");
  assert.equal(manager.allTasks[1].output, "Child preset changed");

  manager.newRequest();
  for (let i = 0; i < 2; i++) manager.submit("timeout", undefined, async (_, record) => {
    record(Promise.resolve({ partial: true }));
    throw new DOMException("Timed out", "TimeoutError");
  });
  await manager.collect(true);
  const second = await manager.snapshot(2);
  assert.equal(status(), "≈$0.250 ⚠" + gap + "✘ 3");
  manager.restore(second, [first]);
  bar.paint();
  assert.equal(status(), "≈$0.250 ⚠" + gap + "✘ 3");
});

test("partial prices, legacy data, queued cancellations and zero are distinct", t => {
  const { manager, bar, status } = setup(t);
  const done = { taskId: 1, state: "completed", elapsed: 20, name: "test" };
  function restore(cost: unknown, elapsed: number | null, partial = false) {
    manager.restore({ completed: 1, failed: 1, lastId: 1, tasks: [
      { ...done, cost: 0, partial }, { ...done, taskId: 2, state: "failed", elapsed, cost },
    ] });
    bar.paint();
  }
  restore(undefined, null);
  assert.match(status()!, /∴ 2\s+≈\$0\.000\s+#1/);
  for (const bad of [undefined, "3", NaN, -1, Infinity]) {
    restore(bad, 1);
    assert.match(status()!, /∴ 2\s+≈\$0\.000 ⚠/);
  }
  restore(1.342, 1, true);
  assert.match(status()!, /∴ 2\s+≈\$1\.342 ⚠/);
  bar.setBar(defaultBar.map(item => item.id === "cost" ? { ...item, format: "off" } : item));
  assert.doesNotMatch(status()!, /≈|\$|⚠|·/);
});

test("the footer shows live runtime, freezes on completion and survives new requests until disabled", async t => {
  const { manager, bar, status, advance } = setup(t);
  assert.equal(status(), "∴");
  const gate = Promise.withResolvers<void>();
  manager.submit("check", undefined, () => gate.promise);
  assert.equal(status(), `∴ ∴ 1${gap}0:00${gap}▪▫`);
  advance(62_900);
  assert.match(status()!, /^∴ ∴ 1\s+1:02\s+▪▫$/);
  manager.newRequest();
  advance(100);
  gate.resolve();
  await manager.collect(true);
  advance(5000);
  assert.match(status()!, /^∴ ∴ 1\s+1:03\s+✔ 1$/);
  manager.newRequest();
  assert.match(status()!, /^∴ ∴ 1\s+1:03\s+✔ 1$/);
  manager.submit("second", undefined, async () => { throw new Error("failed"); });
  assert.match(status()!, /^∴ ∴ 2\s+#2 0:00\s+▪▫\s+✔ 1$/);
  advance(2000);
  await manager.collect(true);
  manager.newRequest();
  manager.newRequest();
  assert.match(status()!, /^∴ ∴ 2\s+#2 0:02\s+✔ 1\s+✘ 1$/);
  const snapshot = await manager.snapshot();
  manager.restore(undefined);
  bar.paint();
  assert.equal(status(), "∴");
  manager.restore(snapshot);
  bar.paint();
  assert.match(status()!, /^∴ ∴ 2\s+#2 0:02\s+✔ 1\s+✘ 1$/);
  bar.clear();
  assert.equal(status(), undefined);
});

test("total time adds overlapping runtimes before rounding and follows branch history", async t => {
  const { manager, bar, status, advance } = setup(t);
  bar.setBar([{ id: "totalTime", format: "short" }, { id: "elapsed", format: "short" }]);
  assert.equal(status(), undefined);
  const gate = Promise.withResolvers<void>();
  manager.submit("first", undefined, () => gate.promise);
  assert.equal(status(), `Σ 0:00${gap}0:00`);
  advance(1000);
  manager.submit("second", undefined, async () => { throw new Error("failed"); });
  manager.submit("queued", undefined, async () => {});
  advance(1500);
  assert.equal(status(), `Σ 0:04${gap}0:02`);
  await manager.cancelTask(3);
  await manager.tasks[1].result;
  advance(3000);
  gate.resolve();
  await manager.collect(true);
  const first = await manager.snapshot();
  manager.newRequest();
  advance(5000);
  assert.equal(status(), `Σ 0:07${gap}0:05`);

  manager.submit("next request", undefined, async () => {});
  advance(60_000);
  await manager.collect(true);
  const second = await manager.snapshot(3);
  bar.setBar([{ id: "totalTime", format: "long" }]);
  assert.equal(status(), "Total time 1:07");
  manager.restore(second);
  bar.paint();
  assert.equal(status(), "Total time 1:00 ⚠", "missing earlier runtimes");
  manager.restore(second, [first, first]);
  bar.paint();
  assert.equal(status(), "Total time 1:07");
  manager.restore(undefined);
  bar.paint();
  assert.equal(status(), undefined);
});

test("the timer starts when a queued child gets a slot", async t => {
  const { manager, bar, status, advance } = setup(t);
  bar.setBar(defaultBar.map(item => item.id === "total" ? { ...item, format: "off" } : item));
  manager.configure({ ...manager.limits, concurrency: 1 });
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  manager.submit("first", undefined, () => first.promise);
  assert.match(status()!, /^∴ 0:00\s+▪$/);
  manager.submit("second", undefined, () => second.promise);
  advance(8000);
  first.resolve();
  await manager.tasks[0].result;
  assert.match(status()!, /^∴ #2 0:00\s+▪\s+✔ 1$/);
  advance(2500);
  second.resolve();
  await manager.collect(true);
  assert.match(status()!, /^∴ #2 0:02\s+✔ 2$/);
});

test("the indicator, ID and timer follow the displayed child while total and capacity use fixed colors", async t => {
  const { manager, status } = setup(t, (color, text) => `[${color}]${text}`);
  assert.equal(status(), "[accent]∴");
  const gate = Promise.withResolvers<void>();
  manager.submit("first", undefined, async () => { throw new Error("failed"); });
  manager.submit("second", undefined, () => gate.promise);
  await manager.tasks[0].result;
  assert.match(status()!, /^\[accent\]∴ \[muted\]∴ \[text\]2\s+\[accent\]#2 \[accent\]0:00\s+\[accent\]▪\[dim\]▫\s+\[error\]✘/);
  gate.resolve();
  await manager.tasks[1].result;
  assert.match(status()!, /^\[success\]∴ \[muted\]∴ \[text\]2\s+\[success\]#2 \[success\]0:00\s+\[success\]✔ \[text\]1/);
  manager.submit("third", undefined, async () => { throw new Error("failed"); });
  await manager.tasks[2].result;
  assert.match(status()!, /^\[error\]∴ \[muted\]∴ \[text\]3\s+\[error\]#3 \[error\]0:00/);
});

test("Total groups all branch children by tier, including queued and missing legacy rows", async t => {
  const { manager, bar, status } = setup(t);
  bar.setBar([{ id: "total", format: "short" }]);
  assert.equal(status(), undefined);
  const gate = Promise.withResolvers<void>();
  manager.submit("a", undefined, () => gate.promise, "standard");
  assert.equal(status(), "🤖 1");
  manager.submit("b", undefined, () => gate.promise, "light");
  manager.submit("c", undefined, () => gate.promise, "light");
  assert.equal(status(), "🪶 2 🤖 1");
  gate.resolve();
  await manager.collect(true);
  const first = await manager.snapshot();
  manager.newRequest();
  manager.submit("d", undefined, async () => { throw new Error("failed"); }, "standard");
  await manager.collect(true);
  const second = await manager.snapshot(3);
  assert.equal(status(), "🪶 2 🤖 2");
  manager.restore(second, [first]);
  bar.setBar([{ id: "total", format: "long" }]);
  assert.equal(status(), "🪶 2 🤖 2 total");
  manager.restore(second);
  bar.paint();
  assert.equal(status(), "🤖 1 ∴ 3 total");
});

test("tier slots follow admission order and the indicator follows the timer through restore", async t => {
  const { manager, bar, status } = setup(t);
  bar.setBar([{ id: "indicator", format: "short" }, { id: "elapsed", format: "short" },
    { id: "running", format: "short" }, { id: "queued", format: "short" }]);
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
  manager.submit("first", undefined, () => gates[0].promise, "light");
  assert.equal(status(), "🪶\u00a0▫ 0:00");
  manager.submit("second", undefined, () => gates[1].promise, "standard");
  manager.submit("third", undefined, () => gates[2].promise, "standard");
  manager.submit("fourth", undefined, () => gates[3].promise, "light");
  assert.equal(status(), `🪶🤖 0:00${gap}◕ 🪶 1 🤖 1`);
  gates[0].resolve();
  await manager.tasks[0].result;
  assert.equal(status(), `🤖🤖 0:00${gap}◕ 🪶 1`);
  gates[2].resolve();
  await manager.tasks[2].result;
  assert.equal(status(), "🤖🪶 0:00");
  gates[1].resolve();
  await manager.tasks[1].result;
  gates[3].reject(new Error("failed"));
  await manager.collect(true);
  assert.equal(status(), "🪶 0:00");
  manager.restore(await manager.snapshot());
  bar.paint();
  assert.equal(status(), "🪶 0:00");
});

test("the first enabled row pins either empty running slots or the shared indicator", async t => {
  const { manager, bar, status } = setup(t);
  const indicator = { id: "indicator", format: "short" } as const;
  const running = { id: "running", format: "long" } as const;
  const off = { ...indicator, format: "off" } as const;
  const idle = "▫▫ 0/2 running";
  bar.setBar([off, running]);
  assert.equal(status(), idle);
  bar.setBar([running, indicator]);
  assert.equal(status(), idle);
  bar.setBar([{ id: "warnings", format: "short" }, running, indicator]);
  assert.equal(status(), idle);
  bar.setBar([{ id: "total", format: "short" }, running]);
  assert.equal(status(), undefined);
  bar.setBar([{ id: "cost", format: "off" }, indicator, running]);
  assert.equal(status(), "∴");
  const gate = Promise.withResolvers<void>();
  manager.submit("task", undefined, () => gate.promise, "standard");
  assert.equal(status(), "🤖\u00a0▫ 1/2 running");
  bar.setBar([indicator]);
  assert.equal(status(), "🤖");
  bar.setBar([off, running]);
  assert.equal(status(), "🤖\u00a0▫ 1/2 running");
  gate.resolve();
  await manager.collect(true);
  assert.equal(status(), idle);
  bar.setBar([{ id: "running", format: "short" }]);
  assert.equal(status(), "\u00a0▫\u00a0▫");
});

test("tier counts replace individual slots when the limit cannot be drawn exactly", async t => {
  const { manager, bar, status } = setup(t);
  const gate = Promise.withResolvers<void>();
  const limit = (concurrency: number) => manager.configure({ ...manager.limits, concurrency });
  bar.setBar([{ id: "running", format: "long" }]);
  limit(3);
  for (const tier of ["standard", "light", "light"] as const) manager.submit(tier, undefined, () => gate.promise, tier);
  assert.equal(status(), "🤖🪶🪶 3/3 running");
  limit(1);
  assert.equal(status(), "🪶 2 🤖 1 3/1 running");
  limit(24);
  assert.equal(status(), "🪶 2 🤖 1 3/24 running");
  bar.setBar([{ id: "running", format: "short" }]);
  assert.equal(status(), "🪶 2 🤖 1");
  gate.resolve();
  await manager.collect(true);
  assert.equal(status(), "▫".repeat(12));
  bar.setBar([{ id: "running", format: "long" }]);
  assert.equal(status(), "0/24 running");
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
  assert.match(status()!, /^∴ ∴ 3\s+#1 0:05\s+▪▪\s+◕ 1$/);

  first.resolve();
  await manager.tasks[0].result;
  assert.match(status()!, /^∴ ∴ 3\s+#2 0:03\s+▪▪\s+✔ 1$/);
  advance(1000);
  third.resolve();
  await manager.tasks[2].result;
  assert.match(status()!, /^∴ ∴ 3\s+#2 0:04\s+▪▫\s+✔ 2$/);
  advance(2000);
  second.reject(new Error("failed"));
  await manager.collect(true);
  advance(5000);
  assert.match(status()!, /^∴ ∴ 3\s+#2 0:06\s+✔ 2\s+✘ 1$/);
});

test("warnings and activity move independently of the ID and timer without repeating a phase", async t => {
  const { manager, status, bar, advance } = setup(t);
  const gate = Promise.withResolvers<void>();
  manager.submit("first", undefined, () => gate.promise);
  advance(10_000);
  manager.submit("second", undefined, () => gate.promise);
  const [first, second] = manager.tasks;
  first.activity = { label: "Model response", since: 5000, warning: false, timeoutMinutes: 10 };
  second.activity = { label: "Tool: bash", since: 10_000, warning: true, timeoutMinutes: 10 };
  advance(65_000);
  assert.equal(status(), `⚠ Tool: bash 1:05${gap}∴ ∴ 2${gap}#1 1:15 Model response${gap}▪▪`);
  bar.setBar([{ id: "activity", format: "long" }, { id: "warnings", format: "long" }]);
  assert.equal(status(), `Model response 1:10${gap}⚠ Tool: bash 1:05 (10m timeout)`);
  first.activity.warning = true;
  advance(1000);
  assert.equal(status(), "⚠ +1 Model response 1:11 (10m timeout)");
  bar.setBar([{ id: "warnings", format: "short" }]);
  assert.equal(status(), "⚠ +1 Model response 1:11");
  bar.setBar(defaultBar.map(item => ({ ...item, format: "off" })));
  assert.equal(status(), undefined);
  bar.setBar([{ id: "warnings", format: "off" }, { id: "activity", format: "short" }]);
  assert.equal(status(), "Model response");
  first.activity.warning = second.activity.warning = false;
  first.activity.label = "Retry";
  bar.paint();
  assert.equal(status(), "Retry");
  bar.setBar([{ id: "elapsed", format: "long" }]);
  assert.equal(status(), "Elapsed 1:16");
  bar.setBar([{ id: "elapsed", format: "long" }, { id: "activity", format: "short" }]);
  assert.equal(status(), "Elapsed 1:16 Retry");
  gate.resolve();
  await manager.collect(true);
  assert.equal(status(), "Elapsed 1:06");
});

test("compact layout separates elapsed, total and capacity and drops idle capacity", async t => {
  const { manager, bar, status, advance } = setup(t);
  bar.setBar([
    { id: "indicator", format: "short" },
    { id: "elapsed", format: "short" },
    { id: "total", format: "short" },
    { id: "running", format: "short" },
    { id: "taskId", format: "off" },
    { id: "queued", format: "off" },
    { id: "completed", format: "off" },
    { id: "failed", format: "off" },
  ]);
  manager.configure({ ...manager.limits, concurrency: 6 });
  for (let i = 0; i < 4; i++) manager.submit("done", undefined, async () => {});
  await manager.collect(true);
  const gate = Promise.withResolvers<void>();
  for (let i = 0; i < 3; i++) manager.submit("active", undefined, () => gate.promise);
  advance(30_000);
  assert.equal(status(), `∴ 0:30${gap}∴ 7${gap}▪▪▪▫▫▫`);
  gate.resolve();
  await manager.collect(true);
  assert.equal(status(), `∴ 0:30${gap}∴ 7`);
});

test("untiered short capacity stays square-only and long preserves the exact ratio when limits change", async t => {
  const { manager, bar, status } = setup(t);
  bar.setBar(defaultBar.map(item => item.id === "running" ? item : { ...item, format: "off" }));
  const gate = Promise.withResolvers<void>();
  manager.submit("first", undefined, () => gate.promise);
  manager.submit("second", undefined, () => gate.promise);
  const limit = (concurrency: number) => manager.configure({ ...manager.limits, concurrency });
  limit(1);
  assert.equal(status(), "▪");
  limit(12);
  assert.equal(status(), "\u00a0▪".repeat(2) + "\u00a0▫".repeat(10));
  limit(24);
  assert.equal(status(), "▪" + "▫".repeat(11));
  limit(Number.MAX_SAFE_INTEGER);
  assert.equal(status(), "▪" + "▫".repeat(11));
  bar.setBar([{ id: "running", format: "long" }]);
  assert.equal(status(), "2/9007199254740991 running");
  limit(1);
  assert.equal(status(), "▪ 2/1 running");
  limit(3);
  assert.equal(status(), "▪▪▫ 2/3 running");
  bar.setBar(defaultBar.map(item => item.id === "running" ? { ...item, format: "off" } : item));
  assert.equal(status(), `∴ ∴ 2${gap}#1 0:00`);
  gate.resolve();
  await manager.collect(true);
});

test("bar settings reorder and label live values, suppress hidden and zero counts and restore defaults", async t => {
  const { manager, bar, status, advance } = setup(t);
  const layout: BarItem[] = defaultBar.map(({ id }) => ({ id, format: "long" }));
  layout.reverse();
  bar.setBar(layout);
  assert.equal(status(), undefined);
  const gate = Promise.withResolvers<void>();
  manager.submit("first", undefined, () => gate.promise);
  manager.submit("second", undefined, async () => { throw new Error("failed"); });
  manager.submit("queued", undefined, async () => {});
  advance(71_000);
  assert.match(status()!, /^◕ 1 queued\s+▪▪ 2\/2 running\s+Elapsed 1:11\s+Task #1\s+Total time 2:22\s+∴ 3 total\s+∴ Pi Child$/);
  await manager.tasks[1].result;
  await manager.tasks[2].result;
  bar.setBar(layout.map(item => item.id === "elapsed" ? { ...item, format: "off" } : item));
  assert.match(status()!, /^✘ 1 failed\s+✔ 1 completed\s+▪▫ 1\/2 running\s+Task #1\s+Total time 2:22\s+∴ 3 total\s+∴ Pi Child$/);
  bar.setBar(layout.map(({ id }) => ({ id, format: "off" })));
  gate.resolve();
  await manager.collect(true);
  assert.equal(status(), undefined);
  bar.setBar(defaultBar.map(item => ["running", "queued", "completed", "failed"].includes(item.id)
    ? { ...item, format: "off" } : item));
  assert.equal(status(), `∴ ∴ 3${gap}#1 1:11`);
  manager.restore(await manager.snapshot());
  bar.paint();
  assert.equal(status(), `∴ ∴ 3${gap}#1 1:11`);
  bar.setBar();
  assert.match(status()!, /^∴ ∴ 3\s+#1 1:11\s+✔ 2\s+✘ 1$/);
});
