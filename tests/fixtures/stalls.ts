import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { defaultStalls } from "../../src/stall-settings.ts";
import { assertRetry, bashCall, complete, delegationFixture, messageText, stream } from "./delegation.ts";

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

export async function stalledDelegation(t: TestContext, scenario: "recover" | "exhaust" | "after tool") {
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
