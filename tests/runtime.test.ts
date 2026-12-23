import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// Exercise the real Pi tool registry, RPC menu and print-mode subprocess with a local model.
test("opt-in, codemode delegation, worker isolation, budget and session reset", { timeout: 30000 }, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-child-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agent = join(dir, "agent");
  await mkdir(join(agent, "extensions"), { recursive: true });
  await symlink(fileURLToPath(new URL("../", import.meta.url)), join(agent, "extensions", "pi-child"), "junction");
  await mkdir(join(dir, "work"));
  await writeFile(join(agent, "extensions", "z-automation.ts"), `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    export default function automation(pi) {
      if (process.env.PI_SUBAGENT_DEPTH) {
        if (process.env.PI_CONTEXT_ROLE === "parent" || process.env.PI_CONTEXT_FINGERPRINT || process.env.PI_CHILD_ENABLED) process.exit(9);
        if (process.env.PI_CONTEXT_ROLE) writeFileSync(join(process.env.HOME, "launched"), process.env.PI_CONTEXT_ROLE);
      }
      let queue = false;
      pi.on("input", event => {
        if (event.text === "intercepted" || event.text === "Assigned task:\\nintercepted") return { action: "handled" };
        if (event.text === "automation") return { action: "transform", text: "delegate from transformed follow-up" };
        if (event.text.includes("parent-only-context")) queue = true;
      });
      pi.on("agent_start", () => {
        if (!queue) return;
        queue = false;
        pi.sendUserMessage("automation", { deliverAs: "followUp" });
      });
      pi.registerCommand("automate", {
        handler: async () => { pi.sendUserMessage("delegate via extension"); }
      });
    }
  `);
  const requests: any[] = [];
  let rejected = false;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const request = JSON.parse(body);
    requests.push(request);
    const last = request.messages.at(-1);
    if (last.role === "user" && JSON.stringify(last.content).includes("parent-only-context")) {
      sendRpc({ id: "busy", type: "prompt", message: "missing streamingBehavior" });
    }
    const calls: object[] = [];
    function call(name: string, args: object) {
      calls.push({ id: "call_" + requests.length + "_" + calls.length, index: calls.length, type: "function",
        function: { name, arguments: JSON.stringify(args) } });
    }
    if (last.role === "user" && JSON.stringify(last.content).includes("empty child")) {
      call("pi_child", { task: "intercepted" });
    } else if (last.role === "user" && JSON.stringify(last.content).includes("parallel checks")) {
      call("pi_child", { task: "check one" });
      call("pi_child", { task: "check two" });
    } else if (last.role === "user" && request.model === "worker" && JSON.stringify(last.content).includes("implement")) {
      call("write", { path: "result", content: "implemented" });
      call("bash", { command: "pi --version" });
    } else if (last.role === "user" && JSON.stringify(last.content).includes("delegate")) {
      call("codemode", { code: 'return await tools.pi_child({task: "implement", cwd: "work"})' });
    } else if (last.role === "tool" && request.model === "parent" && JSON.stringify(last.content).includes("worker answer")) {
      call("pi_child", { task: "over budget" });
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    function send(delta: object, finish_reason: string | null = null) {
      const chunk = { id: "test", model: request.model, object: "chat.completion.chunk", created: 123,
        choices: [{ index: 0, delta, finish_reason }] };
      res.write("data: " + JSON.stringify(chunk) + "\n\n");
    }
    send({ role: "assistant", ...(calls.length ? { tool_calls: calls } : { content: request.model + " answer" }) });
    send({}, calls.length ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
    api: "openai-completions", baseUrl: "http://127.0.0.1:" + address.port + "/v1", apiKey: "test",
    compat: { supportsReasoningEffort: true }, models: [{ id: "parent" }, { id: "worker", reasoning: true }],
  } } }));
  await writeFile(join(agent, "settings.json"), JSON.stringify({
    defaultProvider: "fixture", defaultModel: "parent", defaultTools: ["+codemode"], retry: { enabled: false },
  }));
  const cli = fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", import.meta.url));
  const pi = spawn(process.execPath, [cli, "--mode", "rpc", "--no-session", "--session-id", "parent.test", "--no-approve"], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1",
      PI_CONTEXT_ROLE: "parent", PI_CONTEXT_FINGERPRINT: "parent-only" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => { pi.kill(); });
  const lines = createInterface({ input: pi.stdout })[Symbol.asyncIterator]();
  const sendRpc = (data: object) => pi.stdin.write(JSON.stringify(data) + "\n");
  const errors: string[] = [];
  const drafts: string[] = [];
  async function command(message: string, answers: (string | null)[] = []) {
    const results: { sessionId: string; sessionFile: string }[] = [];
    sendRpc(message === "/new" ? { type: "new_session" } : { type: "prompt", message });
    while (true) {
      const line = await lines.next();
      assert.ok(!line.done);
      const event = JSON.parse(line.value);
      if (event.type === "extension_ui_request" && event.method === "notify" && event.notifyType === "error") {
        errors.push(event.message);
      }
      if (event.type === "extension_ui_request" && ["select", "input", "editor"].includes(event.method)) {
        if (event.method === "editor") drafts.push(event.prefill);
        const answer = answers.shift();
        assert.ok(answer !== undefined, JSON.stringify(event));
        if (answer === null) {
          sendRpc({ type: "extension_ui_response", id: event.id, cancelled: true });
          continue;
        }
        const value = event.options?.find((o: string) => o.startsWith(answer)) ?? answer;
        sendRpc({ type: "extension_ui_response", id: event.id, value });
      }
      if (event.type === "tool_execution_end" && event.toolName === "pi_child" && !event.isError) {
        results.push(event.result.details);
      }
      if (event.type === "response") {
        if (event.id === "busy") {
          assert.equal(event.success, false);
          assert.match(event.error, /already processing/);
          rejected = true;
          continue;
        }
        assert.ok(event.success, event.error);
        if (message !== "/automate" && (message.startsWith("/") || event.data?.disposition === "handled")) break;
      }
      if (event.type === "agent_settled") break;
    }
    assert.equal(answers.length, 0);
    return results;
  }
  function exposed(request: any) {
    return JSON.stringify([request.tools, request.messages.filter((m: any) => m.role === "system")]).includes("pi_child");
  }

  function assertLimits(request: any, concurrency: number, launches: number, timeoutMinutes: number) {
    const tool = request.tools.find((t: any) => t.function.name === "pi_child");
    assert.ok(tool.function.description.includes(`Max concurrent children: ${concurrency}.`));
    assert.ok(tool.function.description.includes(`Max launches per user request: ${launches}.`));
    assert.ok(tool.function.description.includes(`Execution timeout per child: ${timeoutMinutes} min (excludes queue time).`));
  }

  await command("before");
  assert.equal(exposed(requests.at(-1)), false);
  await command("/pi-child", ["Model", "fixture/worker", "high", "Max launches", "1", "Enable"]);
  const saved = JSON.parse(await readFile(join(agent, "pi-child.json"), "utf8"));
  assert.deepEqual(saved, { model: "fixture/worker", thinking: "high", concurrency: 3, launches: 1, timeoutMinutes: 10 });
  const [first] = await command("delegate parent-only-context");
  assertLimits(requests[1], 3, 1, 10);
  assert.equal(rejected, true);
  assert.match(JSON.stringify(requests.at(-1).messages), /delegate from transformed follow-up/);
  const workers = requests.filter(r => r.model === "worker");
  assert.equal(workers.length, 2);
  assert.equal(workers[0].reasoning_effort, "high");
  assert.equal(exposed(workers[0]), false);
  assert.doesNotMatch(JSON.stringify(workers[0].messages), /parent-only-context/);
  assert.match(JSON.stringify(workers[1].messages), /Nested Pi launches are disabled/);
  assert.equal(await readFile(join(dir, "work", "result"), "utf8"), "implemented");
  assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /launch limit reached/);
  const root = join(agent, "pi-child", "sessions");
  const firstDir = join(root, "parent.test");
  assert.equal(dirname(first.sessionFile), firstDir);
  assert.deepEqual(await readdir(firstDir), [basename(first.sessionFile)]);
  const transcript = await readFile(first.sessionFile, "utf8");
  const header = JSON.parse(transcript.split("\n")[0]);
  assert.equal(header.type, "session");
  assert.equal(header.id, first.sessionId);
  assert.equal(header.cwd, await realpath(join(dir, "work")));
  assert.match(transcript, /Assigned task:.*implement/);
  assert.match(transcript, /worker answer/);
  assert.doesNotMatch(transcript, /parent-only-context/);
  const conversation = JSON.stringify(requests.at(-1).messages);
  assert.ok(conversation.includes("Child session ID: " + header.id));
  assert.ok(conversation.includes(JSON.stringify(first.sessionFile).slice(1, -1)));
  await command("intercepted");
  const beforeAutomation = requests.length;
  await command("/automate");
  assert.ok(requests.length > beforeAutomation);
  assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /launch limit reached/);
  assert.equal(requests.filter(r => r.model === "worker").length, 2);
  await command("delegate again");
  assert.equal(requests.filter(r => r.model === "worker").length, 4);
  assert.equal((await readdir(firstDir)).length, 2);
  await command("/pi-child", ["Disable"]);
  await command("after");
  assert.equal(exposed(requests.at(-1)), false);
  await command("/pi-child", ["Enable"]);
  await command("/new");
  await command("fresh");
  assert.equal(exposed(requests.at(-1)), false);
  await command("/pi-child", ["Enable"]);
  await command("/pi-child", ["Child timeout", "25", null]);
  await command("updated timeout");
  assertLimits(requests.at(-1), 3, 1, 25);
  await command("/pi-child", ["Disable"]);
  await command("/pi-child", ["Enable"]);
  await command("/pi-child", ["Child timeout", "35792", "Max launches", "2", null]);
  const results = await command("parallel checks");
  assertLimits(requests.at(-1), 3, 2, 25);
  const parents = await readdir(root);
  assert.equal(parents.length, 2);
  const secondDir = join(root, parents.find(name => name !== "parent.test")!);
  assert.equal(results.length, 2);
  assert.notEqual(results[0].sessionId, results[1].sessionId);
  for (const { sessionId, sessionFile } of results) {
    assert.equal(dirname(sessionFile), secondDir);
    assert.ok(basename(sessionFile).endsWith(`_${sessionId}.jsonl`));
    const saved = await readFile(sessionFile, "utf8");
    assert.equal(JSON.parse(saved.split("\n")[0]).id, sessionId);
    assert.match(saved, /Assigned task:.*check (one|two)/);
  }
  await command("/pi-child", ["Max concurrent", "1", null]);
  await command("empty child");
  assertLimits(requests.at(-1), 1, 2, 25);
  const failure = JSON.stringify(requests.at(-1).messages.at(-1));
  assert.match(failure, /Child returned no answer/);
  assert.doesNotMatch(failure, /No project session found/);

  await writeFile(join(agent, "extensions", "unwanted.ts"), `
    import { writeFileSync } from "node:fs";
    writeFileSync("unwanted", "ran");
    export default function unwanted() {}
  `);
  await command("/pi-child", ["Disable"]);
  const script = join(dir, "configure worker.js");
  const launchArgsCommand = [process.execPath, script, "review; echo no-shell"];
  await writeFile(join(agent, "pi-child.json"), JSON.stringify({ ...saved, launchArgsCommand: ["old-launcher"] }));
  await writeFile(script, `
    const { join } = require("node:path");
    const { PI_CHILD_MODEL, PI_CHILD_THINKING, PI_CODING_AGENT_DIR, HOME } = process.env;
    if (process.env.PI_CONTEXT_ROLE || process.env.PI_CONTEXT_FINGERPRINT) throw new Error("Inherited parent metadata");
    if (PI_CHILD_MODEL !== "fixture/worker" || PI_CHILD_THINKING !== "high" || process.cwd() !== HOME) {
      throw new Error("Wrong launch request");
    }
    require("node:fs").appendFileSync("checks", "x");
    console.log(JSON.stringify({
      args: ["--no-extensions", "-e", join(PI_CODING_AGENT_DIR, "extensions", "z-automation.ts")],
      env: { PI_CONTEXT_ROLE: process.argv[2] }
    }));
  `);
  await command("/pi-child", ["Max launches", "2", "Enable"]);
  const settingsFile = join(agent, "pi-child.json");
  assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")).launchArgsCommand, ["old-launcher"]);
  const invalid = JSON.stringify([process.execPath, "-e", 'console.log("invalid")']);
  const broken = JSON.stringify([process.execPath, "-e", 'console.error("bad role"); process.exit(1)']);
  await command("/pi-child", ["Launch command", invalid, broken, null, null]);
  assert.deepEqual(drafts, ['["old-launcher"]', invalid, broken]);
  assert.match(errors.shift()!, /Not saved.*JSON/);
  assert.match(errors.shift()!, /Not saved.*bad role/);
  assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")).launchArgsCommand, ["old-launcher"]);
  await command("/pi-child", ["Launch command", JSON.stringify(launchArgsCommand), null]);
  assert.equal(await readFile(join(dir, "checks"), "utf8"), "x");
  await assert.rejects(readFile(join(dir, "launched")), { code: "ENOENT" });
  assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")), { ...saved, launches: 2, launchArgsCommand });
  assert.equal((await command("parallel checks")).length, 2);
  assert.equal(await readFile(join(dir, "checks"), "utf8"), "xxx");
  assert.equal(await readFile(join(dir, "launched"), "utf8"), launchArgsCommand[2]);
  await assert.rejects(readFile(join(dir, "unwanted")), { code: "ENOENT" });
  await writeFile(script, 'console.error("cannot resolve worker"); process.exit(1)');
  const before = requests.filter(r => r.model === "worker").length;
  assert.equal((await command("parallel checks")).length, 0);
  assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /cannot resolve worker/);
  assert.equal(errors.length, 2);
  for (const error of errors) assert.match(error, /Pi Child: Launch command failed.*cannot resolve worker/);
  assert.equal(requests.filter(r => r.model === "worker").length, before);
  await command("/pi-child", ["Launch command", "", "Disable"]);
  assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")), { ...saved, launches: 2 });

  async function print(args: string[], enabled?: string) {
    const result = promisify(execFile)(process.execPath, [cli, "--no-session", "--no-approve", ...args], {
      cwd: dir, signal: t.signal, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1",
        PI_CHILD_ENABLED: enabled },
    });
    result.child.stdin?.end();
    return result;
  }

  await print(["-p", "default"], "0");
  assert.equal(exposed(requests.at(-1)), false);
  await print(["--pi-child", "-p", "startup"]);
  assertLimits(requests.at(-1), 3, 2, 10);
  const system = requests.at(-1).messages.filter((m: any) => m.role === "system");
  assert.match(JSON.stringify(system), /Proactively use pi_child for substantial, independent subtasks/);
  const start = requests.length;
  await print(["-p", "parallel checks"], "1");
  assertLimits(requests[start], 3, 2, 10);
  const children = requests.slice(start).filter(r => r.model === "worker");
  assert.equal(children.length, 2);
  for (const child of children) {
    assert.equal(child.reasoning_effort, "high");
    assert.equal(exposed(child), false);
  }

  const restricted = await print(["--pi-child", "--tools", "read", "-p", "restricted"]);
  assert.match(restricted.stderr, /allowlist excludes pi_child/);
  assert.equal(exposed(requests.at(-1)), false);

  await writeFile(settingsFile, "{}");
  const { stderr } = await print(["--pi-child", "-p", "unconfigured"]);
  assert.match(stderr, /Pi Child not enabled: .*\/pi-child/);
  assert.equal(exposed(requests.at(-1)), false);
});
