import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runChild } from "../src/runner.ts";
import type { ChildUsage } from "../src/usage.ts";
import { defaultStalls } from "../src/stall-settings.ts";
import { monotonicMs } from "../src/stalls.ts";
import {
  answerCost, assertRetry, bashCall, complete, delegationFixture, directWorker, executionSeconds, messageText,
  stream, toolCost,
} from "./fixtures/delegation.ts";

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

// Keep delivering deltas well inside the threshold. This tests request duration,
// not an idle socket or a missing first token. Bound regressions with a late answer.
function slowStream(res: ServerResponse) {
  const send = stream(res, "worker");
  send({ role: "assistant", content: "partial answer" });
  const interval = setInterval(() => send({ content: "." }), 100);
  const fallback = setTimeout(() => {
    send({}, "stop");
    res.end("data: [DONE]\n\n");
  }, 5000);
  res.once("close", () => { clearInterval(interval); clearTimeout(fallback); });
}

async function stalledDelegation(t: TestContext, scenario: "recover" | "exhaust" | "after tool") {
  let workerRequests = 0;
  const streams: ServerResponse[] = [];
  const warnings: string[] = [];
  const { agent, work, requests, provider, print } = await delegationFixture(t, (res, model, messages) => {
    const last = messages.at(-1);
    if (model === "parent") {
      if (last.tool_call_id === "call_child") {
        complete(res, model, "", [bashCall(messages, "wait", "wait")]);
        return true;
      }
      // Observe the warning in the model's input while the affected operation
      // is still running, not merely in diagnostics or the final failure.
      if ((scenario === "after tool" && workerRequests === 1) || (streams.length === 2 && !streams[1].destroyed)) {
        warnings.push(messageText(last.content));
      }
      return false;
    }
    workerRequests++;
    if (workerRequests === 1 && scenario === "after tool") {
      complete(res, model, "", [{ id: "slow_tool", index: 0, type: "function",
        function: { name: "bash", arguments: JSON.stringify({ command: "printf done >> result; sleep 3", timeout: 240 }) } }]);
    } else if (workerRequests === 1 || (workerRequests === 2 && scenario !== "recover")) {
      streams.push(res);
      slowStream(res);
    } else {
      complete(res, model, "worker answer", []);
    }
    return true;
  });
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: provider("models", "parent", "worker") } }));
  if (scenario === "exhaust") {
    // Keep shutdown in progress past the parent monitor's one-second IPC grace.
    await writeFile(join(agent, "extensions", "slow-shutdown.ts"), `
      export default function(pi) {
        if (process.env.PI_SUBAGENT_DEPTH) pi.on("session_shutdown", () => new Promise(r => setTimeout(r, 1600)));
      }
    `);
  }
  await writeFile(join(agent, "pi-child.json"), JSON.stringify({ model: "fixture/worker", thinking: "off", launches: 1,
    stalls: { ...defaultStalls, modelWarn: 0, modelRetry: 2, retryNotify: 1, toolWarn: 0, toolNotify: 1 } }));
  const sessions = join(work, "sessions");
  const { stderr } = await print(["--session-dir", sessions, "--no-approve", "-p", "delegate"]);
  const parent = requests.filter(r => r.model === "parent").at(-1)!;
  const result = messageText(parent.messages.at(-1).content);
  assert.equal(workerRequests, 2, result + stderr);
  if (scenario !== "after tool") {
    await assertRetry(agent, sessions, requests.filter(r => r.model === "parent"), "model", 2000);
  }
  assert.ok(parent.messages.some(m => m.tool_call_id === "wait"), "parent must exercise CLI wait");
  const workers = requests.filter(r => r.model === "worker");
  if (scenario === "exhaust") {
    const notices = parent.messages.filter(m => /Child #1 .*Still running\./i.test(messageText(m.content)));
    assert.equal(notices.length, 1, "do not wake the parent again during retry teardown");
    assert.equal(notices[0].tool_call_id, "wait");
  }
  return { streams, workers, result, warnings: warnings.join("\n"), work };
}

test("a continuously streaming worker is retried once within one launch", { timeout: 30000 }, async t => {
  const { streams, workers, result } = await stalledDelegation(t, "recover");
  assert.ok(streams[0].destroyed && !streams[0].writableEnded, "the slow request must be interrupted before its answer");
  for (const worker of workers) assert.match(messageText(worker.messages.at(-1).content), /Assigned task:.*run the check/s);
  assert.ok(executionSeconds(workers[1]) < executionSeconds(workers[0]), "retry must spend the original budget");
  assert.match(result, /Child #\d+ completed:.*worker answer/s);
  assert.doesNotMatch(result, /partial answer/);
});

test("a slow retry warns the waiting parent before it is aborted without another attempt", { timeout: 30000 }, async t => {
  const { streams, warnings, result } = await stalledDelegation(t, "exhaust");
  assert.match(warnings, /Child #1\b/i);
  assert.match(warnings, /retry|second attempt|attempt 2/i);
  assert.doesNotMatch(warnings, /partial answer/);
  assert.ok(streams.every(res => res.destroyed && !res.writableEnded));
  assert.match(result, /Child #\d+ failed:/);
  assert.doesNotMatch(result, /partial answer/);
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
