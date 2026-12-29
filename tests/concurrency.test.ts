import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import piChild from "../index.ts";
import { Manager } from "../src/manager.ts";

test("a raised limit starts queued children, and resetting it leaves later ones queued", async () => {
  const manager = new Manager({ concurrency: 1, launches: 5, timeoutMinutes: 10 }, () => {});
  const gate = Promise.withResolvers<void>();
  const submit = () => manager.submit("task", undefined, () => gate.promise);
  const states = () => manager.tasks.map(task => task.state);
  for (let i = 0; i < 3; i++) submit();
  assert.deepEqual(states(), ["running", "queued", "queued"]);
  manager.raiseConcurrency(3);
  assert.deepEqual(states(), ["running", "running", "running"]);
  manager.resetConcurrency();
  submit();
  assert.deepEqual(states(), ["running", "running", "running", "queued"]);
  gate.resolve();
  assert.equal((await manager.collect(true)).length, 4);
});

test("a pi-child line in a message raises the concurrency limit for its request only", { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-child-prompt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR: dir, PI_SUBAGENT_DEPTH: "0" })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  await writeFile(join(dir, "pi-child.json"), JSON.stringify({ model: "fixture/model", thinking: "off", concurrency: 1 }));
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { fixture: {
    api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "test", models: [{ id: "model" }],
  } } }));
  await writeFile(join(dir, "explore.md"), "---\ndescription: Explore\n---\nExplore $@\n\n<pi-child concurrent=\"3\"/>\n");
  let manager!: Manager;
  const configured = Manager.prototype.restore;
  t.mock.method(Manager.prototype, "restore", function (this: Manager, ...args: Parameters<Manager["restore"]>) {
    manager = this;
    return configured.apply(this, args);
  });
  const settingsManager = SettingsManager.inMemory({ defaultProvider: "fixture", defaultModel: "model" });
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager,
    additionalPromptTemplatePaths: [join(dir, "explore.md")], extensionFactories: [piChild] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader, settingsManager,
    sessionManager: SessionManager.inMemory(dir) });
  t.after(() => session.dispose());
  await session.bindExtensions({});

  const seen: number[] = [];
  let steer: string | undefined;
  let withdrawn: string | undefined;
  session.agent.streamFunction = model => {
    seen.push(manager.concurrency);
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "ok" }], api: model.api,
      provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const text = steer;
    steer = undefined;
    const queue = async (input: string | undefined) => {
      if (input) await session.prompt(input, { streamingBehavior: "steer" });
    };
    void (async () => {
      if (withdrawn) {
        await queue(withdrawn);
        withdrawn = undefined;
        session.clearQueue();
      }
      await queue(text);
      stream.push({ type: "done", reason: "stop", message });
    })();
    return stream;
  };
  const run = async (text: string, steered?: string) => {
    seen.length = 0;
    steer = steered;
    await session.prompt(text);
    return [...seen, manager.concurrency];
  };
  assert.deepEqual(await run("/explore topic"), [3, 1]);
  assert.deepEqual(await run('What does <pi-child concurrent="3"/> do?'), [1, 1], "an inline mention raises nothing");
  assert.deepEqual(await run("/explore topic", "more detail"), [3, 3, 1], "a steer keeps the raised limit");
  assert.deepEqual(await run("hello", "/explore topic"), [1, 3, 1], "a steered template raises it on delivery");
  withdrawn = "/explore topic";
  assert.deepEqual(await run("hello", "Explore topic"), [1, 1, 1], "a withdrawn template raises nothing");
  assert.deepEqual(await run('go\n  <pi-child  concurrent = "3" /> \t\nnow'), [3, 1], "extra spaces are fine");
});
