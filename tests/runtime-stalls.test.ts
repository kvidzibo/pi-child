import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runChild } from "../src/runner.ts";
import type { ChildUsage } from "../src/usage.ts";
import { monotonicMs } from "../src/stalls.ts";
import { answerCost, complete, directWorker, executionSeconds, messageText, toolCost } from "./fixtures/delegation.ts";
import { stalledDelegation } from "./fixtures/stalls.ts";

test("the two-minute reminder reaches the next tool turn once and never restarts a final answer", { timeout: 30000 }, async t => {
  let toolTurns = 3;
  const { agent, work, requests, ctx, config } = await directWorker(t, (res, model) => {
    if (requests.length > toolTurns) return false;
    complete(res, model, "", [{ id: "call_" + requests.length, index: 0, type: "function",
      function: { name: "read", arguments: JSON.stringify({ path: "file.txt" }) } }]);
    return true;
  });
  await writeFile(join(work, "file.txt"), "fixture");
  // Advance only the isolated worker's clock, just before and exactly at the threshold.
  await writeFile(join(agent, "extensions", "clock.ts"), `
    import { mock } from "node:test";
    export default function(pi) {
      pi.on("input", () => {
        // Simulate a wall-clock rollback during startup with 121s of real budget left.
        mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() - 300000 });
        let now = BigInt(process.env.PI_CHILD_DEADLINE_MS) - 121000n;
        mock.method(process.hrtime, "bigint", () => now * 1000000n);
        const steps = [999, 1, 1000];
        pi.on("message_end", ({ message }) => {
          if (message.role !== "assistant") return;
          const ms = steps.shift() ?? 0;
          now += BigInt(ms);
          mock.timers.tick(ms);
        });
      });
    }
  `);
  const run = () => runChild({ emit() {} }, ctx, config, "check", work, t.signal, () => {}, () => {}, undefined,
    { deadline: monotonicMs() + 180_000, commandTimeout: 0, wrapUp: t.signal, toolStarted() {} });
  assert.equal((await run()).text, "worker answer");
  assert.equal(executionSeconds(requests[0]), 121);
  assert.deepEqual(requests.map(r => r.messages.filter(m => m.role === "user" &&
    /Wrap up.*partial results/.test(messageText(m.content))).length), [0, 0, 1, 0]);
  assert.match(messageText(requests[2].messages.at(-1).content), /120s left before the execution timeout/);

  // Now the second response crosses the threshold but has no tool calls.
  requests.length = 0;
  toolTurns = 1;
  assert.equal((await run()).text, "worker answer");
  assert.equal(requests.length, 2);
});

test("worker IPC steers once before spawn or mid-run and counts tool starts without stall detection", { timeout: 30000 }, async t => {
  let wrapUp = new AbortController();
  let calls = 0;
  const { agent, work, requests, ctx, config } = await directWorker(t, (res, model) => {
    if (requests.length !== 1 || wrapUp.signal.aborted) return false;
    wrapUp.abort();
    complete(res, model, "", ["read", "missing_tool", "read"].map((name, index) => ({
      id: `call_${index}`, index, type: "function", function: { name, arguments: JSON.stringify({ path: "file.txt" }) },
    })));
    return true;
  });
  const liveCosts: (number | undefined)[] = [];
  let finalUsage: Promise<ChildUsage> | undefined;
  await writeFile(join(work, "file.txt"), "fixture");
  function run(requiresProvider = false) {
    liveCosts.length = 0;
    finalUsage = undefined;
    return runChild({ emit() {} }, ctx, { ...config, requiresProvider }, "do work", work, t.signal,
      usage => { finalUsage = usage; }, (_, price) => liveCosts.push(price.cost), undefined,
      { deadline: monotonicMs() + 600_000, commandTimeout: 60, wrapUp: wrapUp.signal, toolStarted: () => { calls++; } });
  }
  function steering(index: number) {
    return requests[index].messages.filter(m => messageText(m.content).includes("Wrap up now"));
  }
  wrapUp.abort();
  await assert.rejects(run(true), /must keep the provider extension/);
  assert.deepEqual(await finalUsage, { tokens: undefined, cost: 0, workTokens: 0 });
  assert.equal(requests.length, 0);
  assert.equal((await run()).text, "worker answer");
  assert.equal(requests.length, 1);
  assert.equal(steering(0).length, 1);
  assert.equal(calls, 0);

  requests.length = 0;
  wrapUp = new AbortController();
  assert.equal((await run()).text, "worker answer");
  assert.equal(requests.length, 2);
  assert.equal(steering(0).length, 0);
  assert.equal(steering(1).length, 1);
  assert.equal(calls, 3);

  // The settled event may repeat the last turn's cumulative reading.
  assert.deepEqual([...new Set(liveCosts)], [toolCost, toolCost + answerCost]);
  const usage = await finalUsage;
  assert.ok(usage?.workTokens && usage.workTokens > 0);
  assert.deepEqual(usage, { tokens: 9412, cost: toolCost + answerCost, workTokens: usage.workTokens });

  // Losing IPC during startup must not kill or keep the worker alive.
  await writeFile(join(agent, "extensions", "disconnect.ts"), `export default function (pi) {
    pi.on("session_start", () => process.disconnect());
  }`);
  requests.length = 0;
  wrapUp = new AbortController();
  assert.equal((await run()).text, "worker answer");
  assert.equal(requests.length, 2);
  assert.equal(steering(1).length, 0);
  assert.equal(calls, 3);
  assert.deepEqual(liveCosts, []);
  assert.deepEqual(await finalUsage, usage, "the transcript recovers work tokens without IPC");
});

test("a slow worker tool warns the parent and a subsequent slow model turn never replays it", { timeout: 30000 }, async t => {
  const { workers, work, warnings, result } = await stalledDelegation(t, "after tool");
  assert.equal(await readFile(join(work, "result"), "utf8"), "done");
  assert.equal(workers[1].messages.at(-1).tool_call_id, "slow_tool");
  assert.match(warnings, /Child #1\b/i);
  assert.match(warnings, /bash/i);
  assert.doesNotMatch(warnings, /printf done/);
  assert.match(result, /Child #1 completed:.*partial answer/s);
});
