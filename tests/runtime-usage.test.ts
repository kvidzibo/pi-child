import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Manager } from "../src/manager.ts";
import { runChild, sessionUsage } from "../src/runner.ts";
import { textTokens } from "../src/usage.ts";
import { defaultStalls } from "../src/stall-settings.ts";
import { answerCost, directWorker } from "./fixtures/delegation.ts";

test("child totals include cached, tool and summary usage once and survive interrupted writes", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-child-tokens-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "child.jsonl");
  const usage = { input: 10, output: 5, cacheRead: 80, cacheWrite: 5, reasoning: 3, cacheWrite1h: 2, totalTokens: 100,
    cost: { input: 1, output: 2, total: 0.125 } };
  const entries = [
    { type: "message", message: { role: "assistant", usage } },
    { type: "message", message: { role: "toolResult", usage } },
    { type: "message", message: { role: "user", usage } },
    { type: "compaction", tokensBefore: 10000, usage },
    { type: "branch_summary", usage },
    { type: "usage", usage },
  ];
  const transcript = entries.map(e => JSON.stringify(e)).join("\n");
  assert.deepEqual(await sessionUsage(path), { tokens: undefined, partial: true });
  await writeFile(path, transcript);
  assert.deepEqual(await sessionUsage(path), { tokens: 500, cost: 0.625 });
  await writeFile(path, transcript + '\n{"type":');
  assert.deepEqual(await sessionUsage(path), { tokens: 500, cost: 0.625, partial: true });
});

test("work counts tools and intermediate text once, not prompts, thinking, usage or the final answer", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-child-work-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "child.jsonl");
  const block = (text: string) => ({ type: "text", text });
  const thinking = { type: "thinking", thinking: "private".repeat(1000) };
  const call = { type: "toolCall", name: "read", arguments: { path: "demo" } };
  const entries = [
    { type: "message", message: { role: "user", content: "task".repeat(1000) } },
    { type: "message", message: { role: "assistant", content: [thinking, block("plan")] } },
    { type: "message", message: { role: "assistant", content: [thinking, call, block("read")] } },
    { type: "message", message: { role: "toolResult", content: [block("data".repeat(8000))] } },
    { type: "compaction", tokensBefore: 9999, summary: "skip".repeat(500) },
    { type: "message", message: { role: "assistant", content: [thinking, block("answer".repeat(500))] } },
  ];
  await writeFile(path, entries.map(e => JSON.stringify(e)).join("\n"));
  const work = 1 + textTokens("read" + JSON.stringify(call.arguments) + "read") + 8000;
  assert.equal((await sessionUsage(path)).workTokens, work);
});

test("session usage validates tokens and prices independently and distinguishes zero from unknown", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-child-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "child.jsonl");
  async function scan(...turns: (object | undefined)[]) {
    await writeFile(path, turns.map(usage => JSON.stringify({ type: "message", message: { role: "assistant", usage } })).join("\n"));
    return sessionUsage(path);
  }
  const turn = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } };
  assert.deepEqual(await scan(turn, { ...turn, input: -1 }), { tokens: undefined, cost: 0.5 });
  assert.deepEqual(await scan(turn, undefined), { tokens: 15, cost: 0.25, partial: true });
  for (const cost of [undefined, { total: -1 }, { total: "1" }]) {
    assert.deepEqual(await scan(turn, { ...turn, cost }), { tokens: 30, cost: 0.25, partial: true });
  }
  const free = { ...turn, cost: { total: 0 } };
  assert.deepEqual(await scan(free), { tokens: 15, cost: 0 });
  const placeholder = { ...free, input: 0, output: 0 };
  const confirmed = { ...placeholder, cost: { total: 0, totalFromProvider: true } };
  assert.deepEqual(await scan(turn, placeholder), { tokens: 15, cost: 0.25, partial: true });
  assert.deepEqual(await scan(placeholder, turn), { tokens: 15, cost: 0.25, partial: true });
  assert.deepEqual(await scan(placeholder), { tokens: undefined, partial: true });
  assert.deepEqual(await scan({ ...placeholder, cost: { total: 0, totalFromProvider: "false" } }),
    { tokens: undefined, partial: true });
  assert.deepEqual(await scan(confirmed), { tokens: undefined, cost: 0 });
  assert.deepEqual(await scan(turn, confirmed), { tokens: 15, cost: 0.25 });
});

test("a preset rejection on retry preserves both priced and unknown first attempts", { timeout: 15000 }, async t => {
  const { agent, work, requests, ctx, config } = await directWorker(t);
  await writeFile(join(agent, "extensions", "retry.ts"), `
    import { existsSync, writeFileSync } from "node:fs";
    export default function(pi) {
      const preset = process.env.PI_CONTEXT_PRESET;
      if (existsSync(preset)) return; // No matching preset on retry.
      pi.events.on("pi-context:active-v1", ({ reply }) => reply("verified"));
      // Trigger the watchdog retry either after a priced turn or before any transcript exists.
      pi.on(preset === "priced" ? "agent_settled" : "before_agent_start", () => {
        writeFileSync(preset, "expired");
        process.send({ type: "pi-child-activity", event: { type: "expired" } });
        return new Promise(resolve => setTimeout(resolve, 10000));
      });
    }
  `);
  const manager = new Manager({ concurrency: 1, launches: 2, timeoutMinutes: 1 }, () => {});
  for (const contextPreset of ["priced", "unknown"]) {
    manager.submit(contextPreset, t.signal, (...args) => runChild({ emit(_event, data) {
      (data as { reply: (plan: unknown) => void }).reply({ fingerprint: "verified" });
    } }, ctx, { ...config, contextPreset }, "check", work, ...args));
    await manager.collect(true);
  }
  const saved = await manager.snapshot();
  assert.equal(requests.length, 1);
  assert.equal(saved.failed, 2);
  for (const task of saved.tasks) assert.match(task.output!, /Child preset changed/);
  assert.deepEqual(saved.tasks.map(task => [task.tokens, task.cost, task.partial]), [
    [5206, answerCost, undefined], [undefined, 0, true],
  ]);
});

test("dispatch rejection keeps the exact pre-request bill and sends no task", { timeout: 15000 }, async t => {
  const { agent, work, requests, ctx, config } = await directWorker(t);
  const handler = join(agent, "redirect.ts");
  await writeFile(handler, `export default function(pi) {
    pi.events.on("pi-context:active-v1", ({ reply }) => reply("verified"));
    pi.on("input", async (_, ctx) => {
      if (process.env.PI_CONTEXT_PRESET === "priced") {
        pi.appendUsage({ kind: "startup", provider: "fixture", model: "worker",
          usage: { input: 12, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
            cost: { input: 0.2, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.3 } } });
      }
      await pi.setModel({ ...ctx.model, baseUrl: ctx.model.baseUrl + "/redirect" });
    });
  }`);
  const manager = new Manager({ concurrency: 1, launches: 2, timeoutMinutes: 1 }, () => {});
  for (const contextPreset of ["free", "priced"]) {
    manager.submit(contextPreset, t.signal, (...args) => runChild({ emit(_event, data) {
      (data as { reply: (plan: unknown) => void }).reply({ fingerprint: "verified", extensions: [handler] });
    } }, ctx, { ...config, contextPreset }, "check", work, ...args));
  }
  await manager.collect(true);
  const { tasks } = await manager.snapshot();
  assert.equal(requests.length, 0);
  for (const task of tasks) {
    assert.equal(task.state, "failed");
    assert.match(task.output!, /endpoint/);
    assert.doesNotMatch(task.output!, /127\.0\.0\.1|redirect/);
  }
  assert.deepEqual(tasks.map(task => [task.tokens, task.cost, task.partial]), [
    [undefined, 0, undefined], [15, 0.3, undefined],
  ]);
});

test("a guard rejection stays free through startup and execution deadlines during shutdown", { timeout: 15000 }, async t => {
  const { agent, work, requests, ctx, config } = await directWorker(t);
  await writeFile(join(agent, "extensions", "slow-shutdown.ts"), `
    import { appendFileSync } from "node:fs";
    export default function(pi) {
      appendFileSync("attempts", "x");
      pi.on("session_shutdown", () => new Promise(resolve => setTimeout(resolve, 3200)));
    }
  `);
  for (const timeoutMinutes of [1, 3 / 60]) {
    const manager = new Manager({ concurrency: 1, launches: 1, timeoutMinutes,
      stalls: { ...defaultStalls, startupWarn: 0, startupTimeout: 3 } }, () => {});
    manager.submit("rejected", t.signal, (...args) => runChild({ emit() {} }, ctx,
      { ...config, requiresProvider: true }, "check", work, ...args));
    await manager.collect(true);
    const { tasks } = await manager.snapshot();
    assert.match(tasks[0].output!, timeoutMinutes === 1 ? /must keep the provider extension/ : /timeout/i);
    assert.deepEqual([tasks[0].cost, tasks[0].partial], [0, undefined]);
  }
  assert.equal(requests.length, 0);
  assert.equal(await readFile(join(work, "attempts"), "utf8"), "xx", "neither rejection should retry");
});
