import assert from "node:assert/strict";
import fs, { writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { runChild } from "../src/runner.ts";
import type { ChildUsage } from "../src/usage.ts";
import { monotonicMs } from "../src/stalls.ts";
import { answerCost, complete, directWorker, messageText, stream } from "./fixtures/delegation.ts";

test("an overlong report is rewritten once, and only a failed rewrite restores the original", { timeout: 120000 }, async t => {
  type Reply = (res: ServerResponse, model: string) => void;
  const limit = 50_000;
  let rewrite: Reply = () => {};
  const long = () => "o".repeat(limit + 1);
  const { agent, work, requests, ctx, config } = await directWorker(t, (res, model) => {
    if (requests.length === 1) complete(res, model, long(), []);
    else if (requests.length === 2) rewrite(res, model);
    else complete(res, model, "", []);
    return true;
  });
  // A failed rewrite must not enter Pi's retries.
  await writeFile(join(agent, "settings.json"), JSON.stringify({ retry: { enabled: true, baseDelayMs: 1 } }));
  let usage: Promise<ChildUsage> | undefined;
  function run({ seconds = 600, wrapUp = t.signal, signal = t.signal, extension = "" } = {}) {
    requests.length = 0;
    return writeFile(join(agent, "extensions", "scenario.ts"), 
      `export default function(pi) { let turn = 0; ${extension} }`).then(() =>
      runChild({ emit() {} }, ctx, config, "check", work, signal, value => { usage = value; }, () => {}, undefined,
        { deadline: monotonicMs() + seconds * 1000, commandTimeout: 60, wrapUp, toolStarted() {} }));
  }
  const reply = (text: string): Reply => (res, model) => complete(res, model, text, []);
  const truncated = (file: string) => long().slice(0, limit) + "\n[Child output truncated] Transcript: " + file;

  {
    rewrite = reply("short report");
    assert.equal((await run()).text, "short report");
    assert.equal(requests.length, 2);
    assert.equal(messageText(requests[1].messages.at(-1).content), `Your report is ${limit + 1} characters. Rewrite it under ` +
      `37500 characters without calling tools. Keep findings, file:line references and blockers.`);
    assert.deepEqual(await usage, { tokens: 2 * 5206, cost: 2 * answerCost, workTokens: 0 });
  }

  const call = (name: string, index: number) => ({ id: "call_" + index, index, type: "function",
    function: { name, arguments: JSON.stringify({ command: "touch ran", path: "missing" }) } });
  const abortRewrite = `pi.on("context", (_, ctx) => { if (++turn === 2) ctx.abort(); });`;
  const hang: Reply = () => {};
  const failures: [string, Reply, string?][] = [
    ["empty", reply("")],
    ["blank", reply(" \n")],
    ["error", res => { res.writeHead(400).end("bad request"); }],
    ["retryable error", (res, model) => { stream(res, model)({ role: "assistant", content: "partial" }); res.destroy(); }],
    ["length", (res, model) => {
      const send = stream(res, model);
      send({ role: "assistant", content: "cut" });
      send({}, "length");
      res.end("data: [DONE]\n\n");
    }],
    ["tools", (res, model) => complete(res, model, "", [call("bash", 0), call("missing_tool", 1)])],
    ["aborted", hang, abortRewrite],
  ];
  for (const [name, response, extension] of failures) {
    rewrite = response;
    const { text, sessionFile } = await run({ extension }).catch(error => assert.fail(name + ": " + error));
    assert.equal(text, truncated(sessionFile), name);
    if (name !== "aborted") assert.equal(requests.length, 2, name); // Can abort before sending.
    assert.ok((await usage)!.cost! >= answerCost, name);
    assert.equal((await usage)!.workTokens, 0, name);
  }
  await assert.rejects(fs.access(join(work, "ran")), "the rewrite must not run tools");

  rewrite = reply(" ".repeat(50_002) + "short report");
  assert.equal((await run()).text, "short report");

  // A stalled rewrite gives up before the parent's deadline.
  rewrite = hang;
  const stalled = await run({ extension: `
    const set = globalThis.setTimeout; // A rewrite may take 365s.
    globalThis.setTimeout = (fn, ms, ...args) => set(fn, ms === 365000 ? 200 : ms, ...args);` });
  assert.equal(stalled.text, truncated(stalled.sessionFile));
  assert.equal(requests.length, 2);

  // A later turn supersedes both the rewrite and the original.
  rewrite = reply("short report");
  await assert.rejects(run({ extension: `pi.on("turn_end", () => { turn++; });
    pi.on("agent_before_settle", () => turn === 2 ? { continue: true, entries: [
      { type: "custom_message", customType: "more", display: false, content: "Continue" }] } : undefined);` }),
    /Child returned no answer/);
  assert.equal(requests.length, 3);

  // Timeout and cancellation during the rewrite fail like any other turn, but keep the known cost.
  const stop = new AbortController();
  rewrite = () => stop.abort(new Error("Stopped by parent"));
  await assert.rejects(run({ signal: stop.signal }), /Stopped by parent/);
  assert.partialDeepStrictEqual(await usage, { cost: answerCost, partial: true });

  // Wrapping up during the rewrite must not add a turn that replaces it.
  const during = new AbortController();
  rewrite = (res, model) => {
    during.abort();
    setTimeout(() => complete(res, model, "short report", []), 200);
  };
  assert.equal((await run({ wrapUp: during.signal })).text, "short report");
  assert.equal(requests.length, 2);

  for (const options of [{ wrapUp: AbortSignal.abort() }, { seconds: 375 }]) {
    const { text, sessionFile } = await run(options);
    assert.equal(text, truncated(sessionFile));
    assert.equal(requests.length, 1);
  }
});
