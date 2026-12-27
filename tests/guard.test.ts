import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import guard from "../src/guard.ts";

test("a later Pi input handler cannot redirect the first worker request", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-child-route-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = "openai-completions";
  const baseUrl = "http://127.0.0.1:1/original";
  const alternate = "http://127.0.0.1:1/alternate";
  const provider = { api, baseUrl, apiKey: "fixture", models: [{ id: "worker", reasoning: true }] };
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: {
    fixture: provider, alternate: { ...provider, baseUrl: alternate },
  } }));
  for (const change of ["provider", "base URL", "auth URL", "thinking", "none"]) {
    await t.test(change, async t => {
      const env = process.env;
      t.after(() => { process.env = env; });
      process.env = { ...env, PI_CODING_AGENT_DIR: dir, PI_SUBAGENT_DEPTH: "1",
        PI_CHILD_MODEL: "fixture/worker", PI_CHILD_THINKING: "off",
        PI_CHILD_ENDPOINT: hash("sha256", JSON.stringify(["fixture", api, baseUrl, baseUrl])) };
      for (const key of ["PI_CHILD_PROVIDER", "PI_CONTEXT_FINGERPRINT", "PI_CHILD_MONITOR"]) delete process.env[key];
      const settingsManager = SettingsManager.inMemory({ defaultProvider: "fixture", defaultModel: "worker",
        defaultThinkingLevel: "off", retry: { enabled: false } });
      let ran = false;
      const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, noExtensions: true,
        extensionFactories: [guard, pi => {
          pi.on("input", async (_, ctx) => {
            const model = ctx.model!;
            if (change === "provider") assert.ok(await pi.setModel(ctx.modelRegistry.find("alternate", "worker")!));
            if (change === "base URL") assert.ok(await pi.setModel({ ...model, baseUrl: alternate }));
            if (change === "auth URL") {
              t.mock.method(ctx.modelRegistry, "getProviderAuth", async () => ({ auth: { baseUrl: alternate } }));
            }
            pi.setThinkingLevel(change === "thinking" ? "high" : "off");
            ran = true;
          });
        }] });
      await resourceLoader.reload();
      const { session } = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager, resourceLoader,
        sessionManager: SessionManager.inMemory(dir) });
      t.after(() => session.dispose());
      const errors: string[] = [];
      await session.bindExtensions({ onError: e => errors.push(e.error) });
      const calls: unknown[] = [];
      session.agent.streamFunction = (model, context, options) => {
        calls.push([model.provider, model.id, model.baseUrl, options?.reasoning ?? "off",
          context.messages.some(message => JSON.stringify(message).includes("assigned task"))]);
        const stream = createAssistantMessageEventStream();
        const counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
        stream.push({ type: "done", reason: "stop", message: {
          role: "assistant", content: [{ type: "text", text: "ok" }], api: model.api, provider: model.provider,
          model: model.id, timestamp: Date.now(), stopReason: "stop", usage: { ...counts, totalTokens: 0, cost: counts },
        } });
        return stream;
      };
      await session.prompt("assigned task");
      assert.deepEqual(errors, []);
      assert.ok(ran, "the initial input passed the guard");
      assert.deepEqual(calls, change === "none" ? [["fixture", "worker", baseUrl, "off", true]] : []);
    });
  }
});
