import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs, { readFile, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Manager } from "../src/manager.ts";
import { runChild } from "../src/runner.ts";
import type { ChildUsage } from "../src/usage.ts";
import { monotonicMs } from "../src/stalls.ts";
import {
  answerCost, bookkeeping, complete, directWorker, executionSeconds, messageText, stream,
} from "./fixtures/delegation.ts";

// Pi redirects console output, but not direct fd writes or inherited stdout.
const noisyWorker = `
  import { writeSync } from "node:fs";
  import { execFileSync } from "node:child_process";
  writeSync(1, "startup diagnostic\\n");
  execFileSync(process.execPath, ["-e", "process.stdout.write('helper diagnostic')"],
    { stdio: ["ignore", "inherit", "ignore"] });
`;

test("a no-pipes spawn failure releases the slot and the same parent can launch again",
    { skip: process.platform !== "linux", timeout: 15000 }, async t => {
  const { agent, work, config, requests } = await directWorker(t);
  const parent = fileURLToPath(new URL("./fixtures/low-fd.ts", import.meta.url));
  await promisify(execFile)("sh", ["-c", 'ulimit -n 128 && exec "$@"', "sh", process.execPath, parent, JSON.stringify(config)], {
    cwd: work, signal: t.signal, env: { PATH: process.env.PATH, HOME: work, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" },
  });
  assert.deepEqual(requests.map(r => r.model), ["worker"]);
});

for (const [tail, context] of [["native", ""], ["custom", bookkeeping]]) {
  test(`raw stdout cannot replace or prefix a ${tail} print answer`, { timeout: 15000 }, async t => {
    const { agent, work, ctx, config } = await directWorker(t);
    await writeFile(join(agent, "extensions", "noise.ts"), `${noisyWorker}
      export default function(pi) { ${context} }`);
    const result = await runChild({ emit() {} }, ctx, config, "check", work, t.signal, () => {}, () => {}, undefined,
      { deadline: monotonicMs() + 60_000, commandTimeout: 60, wrapUp: t.signal, toolStarted() {} });
    assert.equal(result.text, "worker answer");
    assert.ok(result.sessionFile.endsWith(`_${result.sessionId}.jsonl`));
  });
}

test("a Codex report doesn't wait for the server to end the connection", { timeout: 15000 }, async t => {
  const { agent, work, ctx, config } = await directWorker(t);
  let answered = 0;
  const closing = Promise.withResolvers<void>();
  const server = createServer((_, res) => { res.writeHead(404).end(); });
  server.on("upgrade", (req, socket) => {
    t.after(() => socket.destroy());
    socket.on("error", () => {});
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const send = (event: object) => {
      const data = Buffer.from(JSON.stringify(event));
      const header = Buffer.from([0x81, 126, 0, 0]);
      header.writeUInt16BE(data.length, 2);
      socket.write(Buffer.concat([header, data]));
    };
    let input = Buffer.alloc(0);
    socket.on("data", chunk => {
      input = Buffer.concat([input, chunk]);
      if (input[0] === 0x88) {
        closing.resolve();
        setTimeout(() => socket.end(Buffer.from([0x88, 0])), 2000);
        return;
      }
      // The request is one masked text frame with an extended length.
      if (input.length < 10) return;
      const length = input[1] === 0xfe ? 8 + input.readUInt16BE(2) : 14 + Number(input.readBigUInt64BE(2));
      if (input.length < length) return;
      input = input.subarray(length);
      const item = { type: "message", id: "msg", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "codex answer", annotations: [] }] };
      send({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } });
      send({ type: "response.output_item.done", output_index: 0, item });
      send({ type: "response.completed", response: { id: "response", status: "completed", output: [item],
        usage: { input_tokens: 5000, output_tokens: 206, total_tokens: 5206 } } });
      answered = performance.now();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const route = { api: "openai-codex-responses", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  const file = join(agent, "models.json");
  const { providers } = JSON.parse(await readFile(file, "utf8"));
  const account = JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } });
  Object.assign(providers.fixture, route, { apiKey: `x.${Buffer.from(account).toString("base64")}.x` });
  await writeFile(file, JSON.stringify({ providers }));
  const result = await runChild({ emit() {} }, ctx, { ...config, ...route }, "check", work, t.signal, () => {}, () => {}, undefined,
    { deadline: monotonicMs() + 60_000, commandTimeout: 60, wrapUp: t.signal, toolStarted() {} });
  const elapsed = performance.now() - answered;
  assert.equal(result.text, "codex answer");
  await closing.promise; // Pi still closes the connection properly.
  assert.ok(elapsed < 1000, `report took ${elapsed} ms`);
});

test("only oversized answers include a transcript path", { timeout: 60000 }, async t => {
  let answer = "";
  const { agent, work, requests, ctx, config } = await directWorker(t, (res, model) => {
    complete(res, model, answer, []);
    return true;
  });
  const limit = 50_000;
  const run = () =>
    runChild({ emit() {} }, ctx, config, "check", work, t.signal, () => {}, () => {}, undefined,
      { deadline: monotonicMs() + 600_000, commandTimeout: 60, wrapUp: t.signal, toolStarted() {} });
  for (const context of ["", bookkeeping]) {
    await writeFile(join(agent, "extensions", "context.ts"), `export default function(pi) { ${context} }`);
    answer = "a".repeat(limit);
    requests.length = 0;
    const exact = await run();
    assert.equal(exact.text, answer);
    assert.equal(requests.length, 1);
    answer += "\n\n";
    assert.equal((await run()).text, answer.trim());
    assert.equal(requests.length, 2);
    requests.length = 1;
    answer = answer.trim();
    assert.ok(exact.sessionFile.endsWith(`_${exact.sessionId}.jsonl`));
    answer += "b";
    const over = await run();
    assert.equal(requests.length, 3, "one rewrite, even if it is still too long");
    assert.equal(over.text, answer.slice(0, limit) + "\n[Child output truncated] Transcript: " + over.sessionFile);
    answer += "extra evidence";
    const { text, sessionFile } = await run();
    assert.equal(text, answer.slice(0, limit) + "\n[Child output truncated] Transcript: " + sessionFile);
    const entries = (await readFile(sessionFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.match(messageText(entries.findLast(e => e.message?.role === "assistant").message.content), /extra evidence/);
    if (context) assert.equal(entries.at(-1).customType, "pinote-context");
  }
  answer = "x".repeat(limit - 1) + "🧪";
  assert.ok((await run()).text.isWellFormed());
});

test("raw stdout and bookkeeping never revive an earlier answer or an unsuccessful final turn", { timeout: 30000 }, async t => {
  const { agent, work, requests, ctx, config } = await directWorker(t);
  await writeFile(join(agent, "extensions", "noise.ts"), `${noisyWorker} export default function() {}`);
  for (const scenario of ["native empty", "empty", "removed", "tool", "error", "aborted", "length",
    "abort at settlement", "nonzero", "rejected"]) {
    await writeFile(join(agent, "extensions", "context.ts"), `export default function(pi) {
      const scenario = ${JSON.stringify(scenario)};
      let turn = 0;
      pi.on("message_end", ({ message }) => {
        if (message.role !== "assistant" || ++turn === 1) return;
        if (scenario.endsWith("empty")) return { message: { ...message, content: [] } };
        if (scenario === "tool") return { message: { ...message, stopReason: "toolUse", content: [
          { type: "toolCall", id: "read", name: "read", arguments: { path: "missing" } },
        ] } };
        if (["error", "aborted", "length"].includes(scenario)) return { message: { ...message, stopReason: scenario } };
      });
      pi.on("turn_end", ({ messageEntryId }) => {
        if (turn === 2 && scenario === "removed") return { entries: [
          { type: "context_edit", targetId: messageEntryId, replacement: null },
        ] };
      });
      pi.on("tool_call", () => ({ block: true, terminate: true, reason: "blocked" }));
      pi.on("agent_before_settle", (_event, ctx) => {
        if (turn === 1) return { continue: true, entries: [
          { type: "custom_message", customType: "more", display: false, content: "Finish the report" },
        ] };
        if (scenario === "abort at settlement") ctx.abort();
      });
      ${scenario === "native empty" ? "" : bookkeeping}
      if (scenario === "nonzero") pi.on("session_shutdown", () => { process.exitCode = 19; });
    }`);
    const before = requests.length;
    const rejected = scenario === "rejected";
    const expected = rejected ? /must keep the provider/ : scenario === "nonzero" ? /exited with 19/ : /Child returned no answer/;
    await assert.rejects(runChild({ emit() {} }, ctx, { ...config, requiresProvider: rejected }, "check", work,
      t.signal, () => {}, () => {}, undefined,
      { deadline: monotonicMs() + 60_000, commandTimeout: 60, wrapUp: t.signal, toolStarted() {} }),
      expected, scenario);
    assert.equal(requests.length - before, rejected ? 0 : 2, scenario);
  }
});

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

test("children skip only matching Pi Context rules and restores them for legacy injection", { timeout: 30000 }, async t => {
  const { agent, work, requests, ctx, config } = await directWorker(t);
  await writeFile(join(agent, "extensions", "context.ts"), `
    export default function(pi) {
      pi.events.on("pi-context:active-v1", ({ reply }) => reply("verified"));
      if (process.env.PI_CONTEXT_PRESET === "Legacy") pi.registerCommand("pi-model-rules", { handler: async () => {} });
    }
  `);
  const scope = "worker/implementation-only", report = "worker/report-results/light";
  async function prompt(contextPreset: string, ruleIds: string[]) {
    await runChild({ emit(_event, data) {
      (data as { reply: (plan: unknown) => void }).reply({ fingerprint: "verified", ruleIds });
    } }, ctx, { ...config, contextPreset }, "check", work, t.signal, () => {}, () => {}, undefined,
    { deadline: monotonicMs() + 60_000, commandTimeout: 90, wrapUp: t.signal, toolStarted() {} });
    const worker = requests.at(-1)!;
    assert.ok(executionSeconds(worker) <= 60);
    const system = worker.messages.filter(m => m.role === "system").map(m => messageText(m.content)).join("\n");
    assert.match(system, /allow time to report partial results/);
    return system.match(/<addendum>\n(.*?)\n<\/addendum>/s)?.[1];
  }
  assert.equal(await prompt("Renamed", [scope, report]), "Shell timeouts are in seconds (default 90). " +
    "Set the tool's timeout instead of wrapping commands in `timeout`. " +
    "Give a path:line reference for every factual claim about code, and quote errors exactly. Follow the requested length; otherwise be concise.");
  const partial = await prompt("Light Worker", [scope, "worker/report-results"]);
  assert.match(partial!, /Don't edit source or fix failures/);
  assert.doesNotMatch(partial!, /Never delegate/);
  assert.match((await prompt("Legacy", [scope, report]))!, /Never delegate\..*Don't edit source or fix failures/);
});

for (const action of ["cancel", "timeout", "complete", "rejected"]) {
  test(`post-exit session lookup: ${action} with a queued sibling`, { timeout: 10000 }, async t => {
    const { agent, work, ctx, config } = await directWorker(t);
    const dir = join(agent, "pi-child", "sessions", "controls");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const read = fs.readdir;
    const delayed = t.mock.method(fs, "readdir", async (...args: Parameters<typeof read>) => {
      const files = await read(...args);
      if (args[0] === dir) {
        entered.resolve();
        await resume.promise;
      }
      return files;
    });
    syncBuiltinESMExports();
    t.after(() => {
      resume.resolve();
      delayed.mock.restore();
      syncBuiltinESMExports();
    });

    const deadline = new AbortController();
    t.mock.method(AbortSignal, "timeout", () => deadline.signal, { times: 1 });
    const manager = new Manager<Awaited<ReturnType<typeof runChild>> | string>(
      { concurrency: 1, launches: 2, timeoutMinutes: 1 }, () => {});
    const id = manager.submit("worker", t.signal, (...args) => runChild({ emit() {} }, ctx,
      { ...config, requiresProvider: action === "rejected" }, "do work", work, ...args));
    manager.submit("queued", t.signal, async (_, record) => {
      record(Promise.resolve({ tokens: 10, cost: 0.25 }));
      return "slot reused";
    });
    if (action === "rejected") {
      await manager.collect(true);
      const { tasks } = await manager.snapshot();
      assert.match(tasks[0].output!, /must keep the provider extension/);
      assert.deepEqual(tasks.map(task => [task.cost, task.partial]), [[0, undefined], [0.25, undefined]]);
      return;
    }
    await entered.promise;
    assert.equal(manager.tasks[1].state, "queued");
    if (action === "complete") resume.resolve();
    if (action === "timeout") deadline.abort(new DOMException("execution timed out", "TimeoutError"));
    if (action === "cancel") await manager.cancelTask(id);
    const results = await manager.collect(true);
    assert.equal(results.length, 2);
    assert.deepEqual(results[1], { taskId: 2, value: "slot reused" });
    const first = results[0];
    if (action === "complete") {
      assert.ok("value" in first && typeof first.value === "object");
      const { text, sessionId, sessionFile } = first.value;
      assert.equal(text, "worker answer");
      assert.equal(dirname(sessionFile), dir);
      assert.ok(sessionFile.endsWith(`_${sessionId}.jsonl`));
    } else {
      assert.ok("error" in first);
      assert.equal(first.cancelled, action === "cancel");
      assert.match(first.error, action === "cancel" ? /Stopped by parent/ : /execution timed out/);
    }
    // A cancelled job can still contribute usage. For timeout, keep storage
    // blocked through settlement and check that the IPC subtotal survives.
    if (action === "cancel") resume.resolve();
    const { tasks } = await manager.snapshot();
    assert.partialDeepStrictEqual(tasks[0], action === "timeout"
      ? { cost: answerCost, partial: true } : { tokens: 5206, cost: answerCost });
    assert.partialDeepStrictEqual(tasks[1], { tokens: 10, cost: 0.25 });
    resume.resolve();
    assert.deepEqual(await manager.collect(true), []);
  });
}
