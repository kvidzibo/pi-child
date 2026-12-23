import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import piChild from "../index.ts";
import { Manager } from "../src/manager.ts";
import type { runChild } from "../src/runner.ts";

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
  const sessionDir = join(dir, "sessions");
  async function createSession() {
    const settingsManager = SettingsManager.inMemory({ defaultProvider: "fixture", defaultModel: "model" });
    const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      // Another extension can write bookkeeping between the answer and our snapshot.
      extensionFactories: [pi => { pi.on("agent_settled", () => { pi.appendEntry("fixture", {}); }); }, piChild] });
    await resourceLoader.reload();
    const { session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader, settingsManager,
      sessionManager: SessionManager.create(dir, sessionDir), noTools: "builtin" });
    t.after(() => session.dispose());
    await session.bindExtensions({ onError: error => errors.push(error.error) });
    assert.ok(session.getActiveToolNames().includes("pi_child"));
    session.agent.streamFunction = model => {
      const stream = createAssistantMessageEventStream();
      const counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
      const message: AssistantMessage = {
        role: "assistant", content: [{ type: "text", text: "done" }], api: model.api, provider: model.provider,
        model: model.id, timestamp: Date.now(), stopReason: "stop",
        usage: { ...counts, totalTokens: 0, cost: counts },
      };
      stream.push({ type: "done", reason: "stop", message });
      return stream;
    };
    return session;
  }

  function stats(manager: SessionManager) {
    return manager.getBranch().flatMap(entry =>
      entry.type === "custom" && entry.customType === "pi-child-stats" ? [entry.data] : []);
  }

  type ChildManager = Manager<Awaited<ReturnType<typeof runChild>>>;
  async function prompt(session: AgentSession, outcomes: ("completed" | "failed")[]) {
    requests.mock.resetCalls();
    let start: { manager: ChildManager; totals: number[]; lastId?: number; ids: number[] } | undefined;
    let beforeSettled: unknown[] | undefined;
    let settled: unknown[] | undefined;
    const unsubscribe = session.subscribe(event => {
      if (event.type === "agent_start" && !start) {
        const manager = requests.mock.calls.at(-1)?.this as ChildManager | undefined;
        assert.ok(manager, "expected a child manager for the user prompt");
        start = { manager, totals: [manager.completed, manager.failed], lastId: manager.lastFinished?.taskId,
          ids: outcomes.map((outcome, index) => manager.submit(`task ${index + 1}`, undefined, async () => {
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
    return { ...start, beforeSettled, settled };
  }

  const session = await createSession();
  const first = await prompt(session, ["completed", "failed", "completed"]);
  assert.deepEqual(first.ids, [1, 2, 3]);
  assert.deepEqual(first.beforeSettled, []);
  assert.equal(first.settled.length, 1);
  assert.partialDeepStrictEqual(first.settled[0], { completed: 2, failed: 1, lastId: 3 });
  const file = session.sessionManager.getSessionFile();
  assert.ok(file);
  assert.deepEqual(stats(SessionManager.open(file)), first.settled);

  const answer = session.sessionManager.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant");
  assert.ok(answer);
  await session.reload();
  const reloaded = await prompt(session, ["completed"]);
  assert.notEqual(reloaded.manager, first.manager);
  assert.deepEqual(reloaded.totals, [2, 1]);
  assert.equal(reloaded.lastId, 3);
  assert.deepEqual(reloaded.ids, [4]);

  await session.navigateTree(answer.id);
  assert.deepEqual(stats(session.sessionManager), []);
  assert.deepEqual([reloaded.manager.completed, reloaded.manager.failed], [2, 1]);
  await session.reload();
  const branched = await prompt(session, ["failed"]);
  assert.deepEqual(branched.totals, [2, 1]);
  assert.deepEqual(branched.ids, [4]);

  const fresh = await createSession();
  assert.notEqual(fresh.sessionManager.getSessionId(), session.sessionManager.getSessionId());
  const clean = await prompt(fresh, ["completed"]);
  assert.deepEqual(clean.beforeSettled, []);
  assert.deepEqual(clean.totals, [0, 0]);
  assert.equal(clean.lastId, undefined);
  assert.deepEqual(clean.ids, [1]);
});
