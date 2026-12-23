import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piChild from "../index.ts";
import { Manager } from "../src/manager.ts";

test("only genuine, identifiable Pi inputs refresh the launch budget", { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-child-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR: dir, PI_SUBAGENT_DEPTH: "0" })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  await writeFile(join(dir, "pi-child.json"), JSON.stringify({ model: "fixture/model", thinking: "off", launches: 1 }));
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { fixture: {
    api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "test", models: [{ id: "model" }],
  } } }));
  const resets = t.mock.method(Manager.prototype, "newRequest");
  let automation!: ExtensionAPI;
  let handleAutomation = false;
  const delayed = Promise.withResolvers<void>();
  let gate: { started: PromiseWithResolvers<void>; resume: PromiseWithResolvers<void> } | undefined;
  const settingsManager = SettingsManager.inMemory({ defaultProvider: "fixture", defaultModel: "model" });
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, extensionFactories: [
    piChild,
    pi => {
      automation = pi;
      pi.on("input", event => {
        if (event.text === "delayed") return delayed.promise;
        if (event.source === "extension" && event.text === "alias for duplicate") {
          return { action: "transform", text: "duplicate" };
        }
        if (event.text === "alias for X") {
          return handleAutomation ? { action: "handled" } : { action: "transform", text: "X" };
        }
        if (event.text === "X" && !handleAutomation) return { action: "handled" };
        if (event.text === "swallowed") return { action: "handled" };
        if (event.source !== "extension" && event.text === "original") return { action: "transform", text: "rewritten" };
        if (event.source === "extension" && event.text === "alias") return { action: "transform", text: "original" };
      });
      pi.on("before_agent_start", async () => {
        if (!gate) return;
        const { started, resume } = gate;
        gate = undefined;
        started.resolve();
        await resume.promise;
      });
    },
  ] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader, settingsManager,
    sessionManager: SessionManager.inMemory(dir), noTools: "builtin" });
  t.after(() => session.dispose());
  const errors: string[] = [];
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

  const deliveries: [string, number][] = [];
  session.subscribe(event => {
    if (event.type !== "message_start" || event.message.role !== "user") return;
    const { content } = event.message;
    const text = typeof content === "string" ? content : content.map(part => part.type === "text" ? part.text : "").join("");
    deliveries.push([text, resets.mock.callCount()]);
  });
  async function enqueueAutomation(input: string, queuedText: string, deliverAs: "steer" | "followUp" = "followUp") {
    const queued = Promise.withResolvers<void>();
    const unsubscribe = session.subscribe(event => {
      if (event.type === "queue_update" && (deliverAs === "steer" ? event.steering : event.followUp).includes(queuedText)) {
        queued.resolve();
      }
    });
    try {
      automation.sendUserMessage(input, { deliverAs });
      await queued.promise;
    } finally {
      unsubscribe();
    }
  }
  async function run(whileStarting: () => Promise<void>) {
    deliveries.length = 0;
    resets.mock.resetCalls();
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    gate = { started, resume };
    const completion = session.prompt("start", { source: "rpc" });
    await Promise.race([started.promise, completion]);
    assert.equal(gate, undefined, "the prompt must enter before_agent_start");
    try {
      await whileStarting();
    } finally {
      resume.resolve();
      await completion;
    }
    assert.deepEqual(errors, []);
  }

  for (const input of ["original", "alias"]) {
    await run(async () => {
      assert.equal(await session.followUp("original", undefined, { source: "rpc" }), "queued");
      await enqueueAutomation(input, "original");
    });
    assert.deepEqual(deliveries, [["start", 1], ["rewritten", 1], ["original", 1]]);
  }
  for (const input of ["original", "alias"]) {
    await run(async () => {
      assert.equal(await session.followUp("original"), "queued");
      await enqueueAutomation(input, "original", "steer");
    });
    assert.deepEqual(deliveries, [["start", 1], ["original", 1], ["rewritten", 1]]);
  }

  await run(async () => {
    await enqueueAutomation("alias", "original");
    assert.equal(await session.followUp("genuine follow-up"), "queued");
    assert.equal(await session.steer("genuine steer"), "queued");
  });
  assert.deepEqual(deliveries, [["start", 1], ["genuine steer", 2], ["original", 2], ["genuine follow-up", 3]]);

  await run(async () => {
    assert.equal(await session.followUp("start"), "queued");
  });
  assert.deepEqual(deliveries, [["start", 1], ["start", 2]]);

  await run(async () => {
    await enqueueAutomation("automated steer", "automated steer", "steer");
    await session.steer("withdrawn steer");
    await session.followUp("withdrawn follow-up");
    session.clearQueue();
    await session.followUp("edited");
    await session.followUp("swallowed");
    await session.followUp("next user");
  });
  assert.deepEqual(deliveries, [["start", 1], ["edited", 2], ["next user", 3]]);

  await run(async () => {
    await enqueueAutomation("withdrawn automation", "withdrawn automation");
    session.clearQueue();
    await session.followUp("genuine resubmission");
    await session.followUp("another follow-up");
  });
  assert.deepEqual(deliveries, [["start", 1], ["genuine resubmission", 2], ["another follow-up", 3]]);

  await run(async () => {
    await session.followUp("original");
    session.clearQueue();
    await enqueueAutomation("alias", "original");
  });
  assert.deepEqual(deliveries, [["start", 1], ["original", 1]]);

  await run(async () => {
    await enqueueAutomation("alias for X", "X");
    assert.equal(await session.followUp("X"), "handled");
  });
  assert.deepEqual(deliveries, [["start", 1], ["X", 1]]);

  // With another item already pending these histories look identical to Pi
  // Child: either the automation or the user was handled by a later hook.
  for (handleAutomation of [false, true]) {
    await run(async () => {
      await session.followUp("first");
      assert.equal(await session.followUp("alias for X", undefined, { source: "extension" }),
        handleAutomation ? "handled" : "queued");
      assert.equal(await session.followUp("X"), handleAutomation ? "queued" : "handled");
    });
    assert.deepEqual(deliveries, [["start", 1], ["first", 2], ["X", 2]]);
  }

  // The handled user marker can also precede the rewritten automation
  // in the same batch. Neither neighboring genuine input should be lost.
  handleAutomation = false;
  for (const trailing of [[], ["B"], ["B", "C"]]) {
    await run(async () => {
      assert.equal(await session.followUp("first"), "queued");
      assert.equal(await session.followUp("X"), "handled");
      await enqueueAutomation("alias for X", "X");
      for (const text of trailing) assert.equal(await session.followUp(text), "queued");
    });
    assert.deepEqual(deliveries, [["start", 1], ["first", 2], ["X", 2], ...trailing.map((text, i) => [text, 3 + i])]);
  }

  await run(async () => {
    await session.followUp("first");
    assert.equal(await session.followUp("X"), "handled");
    assert.equal(await session.followUp("swallowed"), "handled");
    await enqueueAutomation("alias for X", "X");
  });
  assert.deepEqual(deliveries, [["start", 1], ["first", 2], ["X", 2]]);

  // If both ambiguous inputs actually reached Pi, the extra delivery
  // must not spend the next genuine user's marker on rewritten automation.
  await run(async () => {
    await session.followUp("first");
    await session.followUp("second");
    await enqueueAutomation("alias for duplicate", "duplicate");
    await session.followUp("duplicate");
  });
  assert.deepEqual(deliveries, [["start", 1], ["first", 2], ["second", 2], ["duplicate", 2], ["duplicate", 3]]);

  // A handled steer can leave the same stale marker ahead of follow-ups.
  await run(async () => {
    await session.steer("first");
    assert.equal(await session.steer("X"), "handled");
    await enqueueAutomation("alias for X", "X");
  });
  assert.deepEqual(deliveries, [["start", 1], ["first", 2], ["X", 2]]);

  // With only two candidates left and another delivery pending, both
  // inputs must have made it through the later hook.
  await run(async () => {
    await session.followUp("first");
    await session.followUp("second");
    await enqueueAutomation("alias for X", "X");
  });
  assert.deepEqual(deliveries, [["start", 1], ["first", 2], ["second", 3], ["X", 3]]);

  for (const input of ["duplicate", "alias for duplicate"]) {
    await run(async () => {
      await Promise.all([
        session.followUp(input, undefined, { source: "extension" }),
        session.followUp("duplicate"),
      ]);
    });
    assert.deepEqual(deliveries, [["start", 1], ["duplicate", 1], ["duplicate", 2]]);
  }

  for (const [first, second] of [["extension", "rpc"], ["rpc", "extension"], ["rpc", "rpc"]] as const) {
    await run(async () => {
      await Promise.all([
        session.followUp("A", undefined, { source: first }),
        session.followUp("B", undefined, { source: second }),
      ]);
    });
    const count = first === "rpc" ? 2 : 1;
    assert.deepEqual(deliveries, [["start", 1], ["A", count], ["B", second === "rpc" ? count + 1 : count]]);
  }

  // The same visible history as a withdrawn user followed by a rewritten
  // extension input. Pi never reports which input the later hook handled.
  handleAutomation = false;
  await run(async () => {
    assert.equal(await session.followUp("X"), "handled");
    await enqueueAutomation("alias for X", "X");
  });
  assert.deepEqual(deliveries, [["start", 1], ["X", 1]]);
  handleAutomation = true;
  await run(async () => {
    assert.deepEqual(await Promise.all([
      session.followUp("X"),
      session.followUp("alias for X", undefined, { source: "extension" }),
    ]), ["queued", "handled"]);
  });
  assert.deepEqual(deliveries, [["start", 1], ["X", 1]]);

  handleAutomation = false;
  for (const trailing of [["B"], ["B", "C"]]) {
    await run(async () => {
      assert.equal(await session.followUp("X"), "handled");
      await enqueueAutomation("alias for X", "X");
      for (const text of trailing) await session.followUp(text);
    });
    assert.deepEqual(deliveries, [["start", 1], ["X", 1], ...trailing.map((text, i) => [text, 2 + i])]);
  }

  await run(async () => {
    await session.followUp("continue");
    session.clearQueue();
    await session.followUp("continue");
    await session.followUp("B");
    await enqueueAutomation("E", "E");
  });
  assert.deepEqual(deliveries, [["start", 1], ["continue", 2], ["B", 3], ["E", 3]]);

  await run(async () => {
    await session.followUp("original");
    session.clearQueue();
    assert.equal(await session.followUp("swallowed"), "handled");
    await enqueueAutomation("alias", "original");
  });
  assert.deepEqual(deliveries, [["start", 1], ["original", 1]]);

  for (const second of ["B", "alias for duplicate"]) {
    await run(async () => {
      await Promise.all([
        session.followUp("A", undefined, { source: "extension" }),
        session.followUp(second, undefined, { source: "extension" }),
      ]);
      await session.followUp("duplicate");
    });
    assert.deepEqual(deliveries, [["start", 1], ["A", 1], [second === "B" ? "B" : "duplicate", 1], ["duplicate", 2]]);
  }

  const queueAfterDrain = session.subscribe(event => {
    if (event.type === "message_start" && event.message.role === "user" && deliveries.at(-1)?.[0] === "drain") {
      void session.followUp("alias for X", undefined, { source: "extension" });
      void session.followUp("B");
    }
  });
  await run(async () => {
    await session.followUp("drain");
    assert.equal(await session.followUp("X"), "handled");
  });
  queueAfterDrain();
  assert.deepEqual(deliveries, [["start", 1], ["drain", 2], ["X", 2], ["B", 3]]);

  // A later input may still be inside another extension when the first
  // message leaves an apparently empty queue.
  const release = session.subscribe(event => {
    if (event.type === "message_start" && event.message.role === "user" && deliveries.at(-1)?.[0] === "release") {
      delayed.resolve();
      void session.followUp("next");
    }
  });
  await run(async () => {
    await session.followUp("release");
    void session.followUp("delayed");
  });
  release();
  assert.deepEqual(deliveries, [["start", 1], ["release", 2], ["delayed", 3], ["next", 4]]);

  resets.mock.resetCalls();
  await session.prompt("original");
  assert.deepEqual(deliveries.at(-1), ["rewritten", 1]);
});
