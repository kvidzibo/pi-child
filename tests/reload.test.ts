import { cliFile } from "../src/cli.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, createEventBus, DefaultResourceLoader, SessionManager, SettingsManager, type AgentSession, type ExtensionAPI, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import piChild from "../index.ts";
import { loadSettings } from "../src/config.ts";
import guard from "../src/guard.ts";
import { Manager } from "../src/manager.ts";
import type { runChild } from "../src/runner.ts";

function sources(events: ExtensionAPI["events"]) {
  const replies: unknown[] = [];
  events.emit("context:sources-v1", { reply: replies.push.bind(replies) });
  return replies;
}

test("worker declares only its guard messages and execution budget", t => {
  for (const key of ["PI_SUBAGENT_DEPTH", "PATH"]) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  process.env.PI_SUBAGENT_DEPTH = "1";
  const events = createEventBus();
  const pi = { events, on() {} } as unknown as ExtensionAPI;
  piChild(pi);
  guard(pi);
  assert.deepEqual(sources(events), [{
    id: "pi-child", name: "pi-child", path: fileURLToPath(new URL("../src/guard.ts", import.meta.url)),
    messages: { "pi-child-wrap-up": "Wrap-up request", "pi-child-deadline": "Deadline warning",
      "pi-child-rewrite": "Report rewrite request" },
    sections: { child_execution: "Execution budget" },
  }]);
});

test("child session stats persist at settlement and survive reload, but not a fresh session", { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-child-reload-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR: dir, PI_SUBAGENT_DEPTH: "0" })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  await writeFile(join(dir, "pi-child.json"), JSON.stringify({ model: "fixture/model", thinking: "off", concurrency: 1, launches: 3 }));
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { fixture: {
    api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "test", models: [{ id: "model" }],
  } } }));

  const requests = t.mock.method(Manager.prototype, "newRequest");
  const errors: string[] = [];
  let beforeSave: (() => Promise<void>) | undefined;
  let parentError = false;
  const sessionDir = join(dir, "sessions");
  let events!: ExtensionAPI["events"];
  function preview(...selectedTools: string[]) {
    const replies: { path: string; section: string; content: string }[] = [];
    events.emit("system-prompt:preview-v1", { selectedTools, reply: replies.push.bind(replies) });
    return replies;
  }

  async function createSession(uiContext?: ExtensionUIContext) {
    const settingsManager = SettingsManager.inMemory({ defaultProvider: "fixture", defaultModel: "model" });
    const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      // Another extension can write bookkeeping between the answer and our snapshot.
      extensionFactories: [pi => {
        events = pi.events;
        pi.on("agent_settled", async () => {
          pi.appendEntry("fixture", {});
          await beforeSave?.();
        });
      }, piChild] });
    await resourceLoader.reload();
    const { session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader, settingsManager,
      sessionManager: SessionManager.create(dir, sessionDir) });
    t.after(() => session.dispose());
    assert.deepEqual(preview("bash"), []);
    await session.bindExtensions({ uiContext, mode: "rpc", onError: error => errors.push(error.error) });
    assert.ok(session.getActiveToolNames().includes("bash"));
    assert.ok(!session.getActiveToolNames().includes("pi_child"));
    session.agent.streamFunction = model => {
      const stream = createAssistantMessageEventStream();
      const counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
      const message: AssistantMessage = {
        role: "assistant", content: [{ type: "text", text: "done" }], api: model.api, provider: model.provider,
        model: model.id, timestamp: Date.now(), stopReason: "stop",
        usage: { ...counts, totalTokens: 0, cost: counts },
      };
      if (parentError) {
        stream.push({ type: "error", reason: "error", error: { ...message, stopReason: "error", errorMessage: "fixture failure" } });
      } else stream.push({ type: "done", reason: "stop", message });
      return stream;
    };
    return session;
  }

  function stats(manager: SessionManager) {
    return manager.getBranch().flatMap(entry =>
      entry.type === "custom" && entry.customType === "pi-child-stats" ? [entry.data] : []);
  }

  const quoted = `node '${cliFile.replaceAll("'", "'\\''")}' run`;
  const shellEnv = (session: AgentSession) =>
    ({ env: { ...process.env, PI_SESSION_ID: session.sessionManager.getSessionId(), PI_SUBAGENT_DEPTH: "0" } });

  const address = (session: AgentSession) =>
    process.env["PI_CHILD_CLI_" + Buffer.from(session.sessionManager.getSessionId()).toString("hex")];

  type ChildManager = Manager<Awaited<ReturnType<typeof runChild>>>;
  async function prompt(session: AgentSession, outcomes: ("completed" | "failed" | "running")[], usage?: Promise<number>) {
    requests.mock.resetCalls();
    let start: { manager: ChildManager; totals: number[]; lastId?: number; ids: number[] } | undefined;
    let beforeSettled: unknown[] | undefined;
    let settled: unknown[] | undefined;
    let cli: string | undefined;
    let systemPrompt = "";
    const unsubscribe = session.subscribe(event => {
      if (event.type === "agent_start" && !start) {
        systemPrompt = session.systemPrompt;
        cli = systemPrompt.includes(quoted) ? cliFile : undefined;
        const manager = requests.mock.calls.at(-1)?.this as ChildManager | undefined;
        assert.ok(manager, "expected a child manager for the user prompt");
        start = { manager, totals: [manager.completed, manager.failed], lastId: manager.lastFinished?.taskId,
          ids: outcomes.map((outcome, index) => manager.submit(`task ${index + 1}`, undefined, async (signal, record) => {
            if (usage) record(usage.then(tokens => ({ tokens, cost: tokens / 10000 })));
            if (outcome === "running") {
              return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
            }
            if (outcome === "failed") throw new Error("fixture failure");
            return { text: "fixture success", sessionId: "00000000-0000-4000-8000-000000000000",
              sessionFile: join(dir, "child.jsonl") };
          })) };
      }
      if (event.type === "agent_end") beforeSettled = stats(session.sessionManager);
      if (event.type === "agent_settled") settled = stats(session.sessionManager);
    });
    try {
      await session.prompt("Run fixture tasks");
      await session.waitForIdle();
    } finally {
      unsubscribe();
    }
    assert.deepEqual(errors, []);
    assert.ok(start);
    assert.ok(beforeSettled);
    assert.ok(settled);
    assert.equal(cli, cliFile);
    assert.ok(address(session));
    return { ...start, beforeSettled, settled, cli, systemPrompt };
  }

  const session = await createSession();
  assert.deepEqual(preview("read"), []);
  const parentSources = sources(events);
  const startup = preview("bash");
  assert.equal(startup.length, 1);
  assert.deepEqual(parentSources, [{
    id: "pi-child", name: "pi-child", path: startup[0].path,
    messages: { "pi-child": "Child report" }, sections: { child_cli: "CLI instructions" },
  }]);
  assert.ok(startup[0].content.startsWith(`Delegate only via ${quoted}`));
  assert.deepEqual(preview("powershell"), [{ ...startup[0],
    content: startup[0].content.replace(quoted, () => `node '${cliFile.replaceAll("'", "''")}' run`) }]);
  const first = await prompt(session, ["completed", "failed", "completed"]);
  assert.equal(startup[0].path, fileURLToPath(new URL("../index.ts", import.meta.url)));
  assert.deepEqual(preview("bash"), startup);
  assert.ok(first.systemPrompt.includes(startup[0].content));
  assert.deepEqual(sources(events), parentSources);
  assert.deepEqual(first.ids, [1, 2, 3]);
  assert.deepEqual(first.beforeSettled, []);
  assert.equal(first.settled.length, 1);
  assert.partialDeepStrictEqual(first.settled[0], { completed: 2, failed: 1, lastId: 3 });
  const file = session.sessionManager.getSessionFile();
  assert.ok(file);
  assert.deepEqual(stats(SessionManager.open(file)), first.settled);

  const answer = session.sessionManager.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant");
  assert.ok(answer);
  await assert.rejects(promisify(execFile)(process.execPath, [first.cli, "wait"], shellEnv(session)), /No active Pi Child turn/);
  await session.reload();
  await assert.rejects(promisify(execFile)(process.execPath, [first.cli, "wait"], shellEnv(session)), /session unavailable/);
  assert.deepEqual(preview("bash"), startup);
  assert.deepEqual(sources(events), parentSources);
  const reloaded = await prompt(session, ["completed"]);
  assert.equal(reloaded.systemPrompt, first.systemPrompt, "a reload keeps the prompt cache");
  assert.notEqual(reloaded.manager, first.manager);
  assert.deepEqual(reloaded.totals, [2, 1]);
  assert.equal(reloaded.lastId, 3);
  assert.deepEqual(reloaded.ids, [4]);
  const second = reloaded.settled[1] as Awaited<ReturnType<ChildManager["snapshot"]>>;
  assert.deepEqual(second.tasks.map(t => t.taskId), [4], "don't save previous prompts twice");
  await session.reload();
  const restored = await prompt(session, []);
  assert.deepEqual(restored.manager.allTasks.map(t => t.taskId), [1, 2, 3, 4]);
  assert.deepEqual(restored.manager.tasks, []);
  assert.deepEqual(restored.manager.allTasks.map(t => t.output),
    ["fixture success", "fixture failure", "fixture success", "fixture success"]);

  await session.navigateTree(answer.id);
  assert.deepEqual(stats(session.sessionManager), []);
  assert.deepEqual(restored.manager.allTasks.map(t => t.taskId), [1, 2, 3]);
  assert.deepEqual([restored.manager.completed, restored.manager.failed], [2, 1]);
  await session.reload();
  const branched = await prompt(session, ["failed"]);
  assert.deepEqual(branched.totals, [2, 1]);
  assert.deepEqual(branched.ids, [4]);
  await session.reload();
  const resumed = await prompt(session, []);
  assert.deepEqual(resumed.manager.allTasks.map(t => t.state), ["completed", "failed", "completed", "failed"]);
  assert.equal(resumed.manager.allTasks.at(-1)?.output, "fixture failure", "same ID on another branch has its own report");

  const fresh = await createSession();
  assert.notEqual(fresh.sessionManager.getSessionId(), session.sessionManager.getSessionId());
  const clean = await prompt(fresh, ["completed"]);
  assert.deepEqual(clean.beforeSettled, []);
  assert.deepEqual(clean.totals, [0, 0]);
  assert.equal(clean.lastId, undefined);
  assert.deepEqual(clean.ids, [1]);

  // Move to the first answer while the second snapshot is waiting on its transcript.
  const previous = fresh.sessionManager.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant")!;
  const saving = Promise.withResolvers<void>();
  const usage = Promise.withResolvers<number>();
  const snapshot = clean.manager.snapshot.bind(clean.manager);
  t.mock.method(clean.manager, "snapshot", (since: number) => { saving.resolve(); return snapshot(since); });
  const next = prompt(fresh, ["completed"], usage.promise);
  await saving.promise;
  fresh.setSessionName("Renamed while saving");
  const latest = fresh.sessionManager.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant")!;
  const navigation = fresh.navigateTree(previous.id);
  await new Promise(resolve => setImmediate(resolve));
  usage.resolve(8412);
  await Promise.all([navigation, next]);
  assert.equal(clean.manager.completed, 1);
  await fresh.navigateTree(latest.id);
  assert.equal(clean.manager.completed, 2);
  assert.equal(clean.manager.lastFinished?.tokens, 8412);
  assert.equal(clean.manager.lastFinished?.cost, 0.8412);

  // An earlier settlement handler can also navigate before Pi Child starts saving.
  let origin!: string;
  beforeSave = async () => {
    origin = fresh.sessionManager.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant")!.id;
    await fresh.navigateTree(previous.id);
  };
  await prompt(fresh, ["completed"], Promise.resolve(936));
  assert.equal(clean.manager.completed, 1);
  await fresh.navigateTree(origin);
  assert.equal(clean.manager.completed, 3);
  assert.equal(clean.manager.lastFinished?.tokens, 936);

  // A parent model error skips normal collection, leaving only an outstanding worker.
  parentError = true;
  await prompt(fresh, ["running"], Promise.resolve(512));
  assert.deepEqual([clean.manager.completed, clean.manager.failed], [1, 0]);
  await fresh.navigateTree(origin);
  assert.deepEqual([clean.manager.completed, clean.manager.failed], [3, 1]);
  assert.equal(clean.manager.lastFinished?.tokens, 512);
  assert.deepEqual(clean.manager.allTasks.map(task => task.cost), [undefined, 0.8412, 0.0936, 0.0512]);

  // A stalled transcript scan cannot keep the parent from settling or reloading.
  parentError = false;
  beforeSave = undefined;
  await prompt(fresh, ["completed"], new Promise(() => {}));
  await fresh.reload();
  const afterStall = await prompt(fresh, []);
  assert.deepEqual(afterStall.totals, [4, 1]);
  assert.equal(afterStall.manager.lastFinished?.partial, true);
  assert.equal(afterStall.manager.lastFinished?.cost, undefined);
  fresh.dispose();
  assert.equal(address(fresh), undefined);
  assert.ok(address(session), "disposing a second session must not close the first CLI");

  await t.test("switching interfaces keeps the prompt, preview and callable schemas in sync across reloads", async () => {
    const choices: string[] = [];
    const notices: string[] = [];
    const sdk = await createSession({
      async select(_title: string, items: string[]) {
        const choice = choices.shift();
        return choice && items.find(item => item.startsWith(choice));
      },
      input: async () => "5",
      confirm: async () => true,
      notify: (message: string) => notices.push(message),
    } as unknown as ExtensionUIContext);
    async function edit(...steps: string[]) {
      choices.push(...steps);
      await sdk.prompt("/pi-child");
      assert.deepEqual(choices, []);
      assert.deepEqual(errors, []);
    }
    const names = ["pi_child", "pi_child_wait"];
    async function check(mode: "cli" | "tools", light = false) {
      const direct = mode === "tools";
      const expected = direct ? names : [];
      const filter = (names: string[]) => names.filter(name => name.startsWith("pi_child")).sort();
      assert.deepEqual(filter(sdk.getActiveToolNames()), expected);
      assert.deepEqual(filter(sdk.getCallableToolNames()), expected);
      assert.deepEqual(filter(sdk.getAllTools().map(t => t.name)), expected);
      assert.equal(preview(...sdk.getActiveToolNames()).length, direct ? 0 : 1);
      assert.equal(JSON.stringify(sources(events)).includes("child_cli"), !direct);
      await sdk.prompt("check interface");
      const messages = sdk.agent.state.messages;
      const prompt = getCurrentSystemPrompt(messages);
      const tools = getCurrentTools(messages);
      assert.deepEqual(filter(tools.map(t => t.name)), expected);
      if (direct) {
        assert.doesNotMatch(prompt, /pi-child\.cjs|child_cli/);
        assert.match(prompt, /pi_child_wait/);
        assert.equal(prompt.includes("launch one Light child"), light);
        const run = tools.find(t => t.name === "pi_child")!;
        assert.partialDeepStrictEqual(run.parameters, { properties: { tier: { enum: light ? ["light", "standard"] : ["standard"] } } });
        assert.match(run.description, /5 attempts\/request/);
      } else {
        assert.doesNotMatch(prompt, /pi_child/);
        assert.ok(prompt.includes(preview("bash")[0].content));
      }
    }
    await check("cli");
    await edit("Agent interface", "Direct tools", "Max launches");
    assert.equal((await loadSettings()).agentInterface, "tools");
    assert.match(notices.at(-1)!, /\/reload.*new session/);
    await check("cli");
    await sdk.reload();
    assert.equal(address(sdk), undefined);
    await check("tools");
    await edit("Light model", "fixture/model", "off");
    await check("tools", true);
    await edit("Agent interface", "CLI", "Remove Light");
    assert.equal((await loadSettings()).agentInterface, "cli");
    assert.match(notices.at(-1)!, /\/reload.*new session/);
    await check("tools");
    await sdk.reload();
    await check("cli");
    sdk.dispose();
  });

  await t.test("only the editing scope follows a session-only change into a fresh parent", async () => {
    const choices = ["Apply changes to", "Max concurrent", "Agent interface", "Direct tools"];
    const ui = {
      async select(_title: string, items: string[]) {
        const choice = choices.shift();
        if (choice) return items.find(item => item.startsWith(choice));
        assert.match(items[0], /Apply changes to +This session only/);
      },
      input: async () => "7",
      notify() {},
    } as unknown as ExtensionUIContext;
    const sdk = await createSession(ui);
    await sdk.prompt("/pi-child");
    assert.match(preview("bash")[0].content, /7 concurrent/);
    await sdk.reload();
    assert.ok(sdk.getActiveToolNames().includes("pi_child"));
    await sdk.prompt("check session limits");
    const tool = getCurrentTools(sdk.agent.state.messages).find(t => t.name === "pi_child");
    assert.match(tool!.description, /7 concurrent/);

    const fresh = await createSession(ui);
    await fresh.prompt("/pi-child");
    assert.match(preview("bash")[0].content, /1 concurrent/);
    assert.ok(!fresh.getActiveToolNames().includes("pi_child"));
    assert.deepEqual(errors, []);
    fresh.dispose();
    sdk.dispose();
  });

  await writeFile(join(dir, "pi-child.json"), JSON.stringify({ model: "fixture/model", thinking: "off", launches: 1 }));
  for (const path of ["idle reload", "tree after childless automation"]) {
    await t.test(`an exhausted request stays exhausted on ${path}`, async t => {
      const restore = t.mock.method(Manager.prototype, "restore");
      const sdk = await createSession();
      const first = await prompt(sdk, [path === "idle reload" ? "completed" : "failed"]);
      const answer = () => sdk.sessionManager.getBranch().findLast(e =>
        e.type === "message" && e.message.role === "assistant")!.id;
      const spent = answer();
      if (path === "idle reload") {
        await sdk.reload();
      } else {
        await sdk.prompt("automated housekeeping", { source: "extension" });
        const automated = answer();
        sdk.setSessionName("Move past the reply");
        await sdk.navigateTree(automated);
      }
      const manager = restore.mock.calls.at(-1)!.this as ChildManager;
      assert.equal(manager === first.manager, path !== "idle reload");
      const attempts: string[] = [];
      async function attempt(text: string) {
        const unsubscribe = sdk.subscribe(event => {
          if (event.type !== "message_start" || event.message.role !== "user") return;
          try {
            manager.submit(text, undefined, async () => { throw new Error("fixture failure"); });
            attempts.push("accepted");
          } catch (error) {
            attempts.push((error as Error).message);
          }
        });
        try { await sdk.prompt(text, { source: "extension" }); }
        finally { unsubscribe(); }
      }
      await attempt("automated additional launch");
      assert.match(attempts[0], /launch limit reached/);
      assert.equal(requests.mock.callCount(), 1);

      // A childless real prompt resets once. Its reply and the older spent
      // reply must keep distinct budgets even when branching from either.
      await prompt(sdk, []);
      const unspent = answer();
      await sdk.navigateTree(spent);
      await attempt("still exhausted");
      assert.match(attempts[1], /launch limit reached/);
      await sdk.navigateTree(unspent);
      await attempt("spend fresh allowance");
      assert.equal(attempts[2], "accepted");
      assert.equal(requests.mock.callCount(), 1);
      assert.deepEqual(errors, []);
    });
  }
});
