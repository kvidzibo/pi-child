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
  let aliasTarget = "X";
  let delayed = Promise.withResolvers<void>();
  let delayText: string | undefined;
  let rewriting = Promise.withResolvers<void>();
  let gate: { started: PromiseWithResolvers<void>; resume: PromiseWithResolvers<void> } | undefined;
  const settingsManager = SettingsManager.inMemory({ defaultProvider: "fixture", defaultModel: "model" });
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, extensionFactories: [
    piChild,
    pi => {
      automation = pi;
      pi.on("input", event => {
        if (event.text === "delayed" || event.text === delayText) {
          delayText = undefined;
          return delayed.promise;
        }
        if (event.source === "extension" && event.text === "alias for duplicate") {
          return { action: "transform", text: "duplicate" };
        }
        if (event.text === "delayed alias") {
          rewriting.resolve();
          return delayed.promise.then(() => ({ action: "transform" as const, text: "X" }));
        }
        if (event.text === "alias for X") {
          return handleAutomation ? { action: "handled" } : { action: "transform", text: aliasTarget };
        }
        if (event.text === aliasTarget && !handleAutomation) return { action: "handled" };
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

  // Only an intervening observation of the nonempty queue proves that
  // the automation was withdrawn, rather than still in an input hook.
  for (const observed of [false, true]) {
    await run(async () => {
      await enqueueAutomation("withdrawn automation", "withdrawn automation");
      if (observed) assert.equal(await session.followUp("swallowed"), "handled");
      session.clearQueue();
      await session.followUp("genuine resubmission");
      await session.followUp("another follow-up");
    });
    const count = observed ? 2 : 1;
    assert.deepEqual(deliveries, [["start", 1], ["genuine resubmission", count], ["another follow-up", count + 1]]);
  }

  await run(async () => {
    await session.followUp("original");
    session.clearQueue();
    await enqueueAutomation("alias", "original");
  });
  assert.deepEqual(deliveries, [["start", 1], ["original", 1]]);

  for (const [automated, handled] of [["followUp", "steer"], ["followUp", "followUp"], ["steer", "steer"]] as const) {
    for (const prefix of [false, true]) {
      await t.test(`${automated} rewritten to handled ${handled} after ${prefix ? 2 : 0} genuine inputs`, async t => {
        const before = session.sessionManager.getBranch().length;
        const accepted: string[] = [];
        const ids: number[] = [];
        // Try to spend the one launch on every delivery, including automated X.
        t.after(session.subscribe(event => {
          if (event.type !== "message_start" || event.message.role !== "user") return;
          const manager = resets.mock.calls[0].this as Manager<unknown>;
          const text = deliveries.at(-1)![0];
          try {
            ids.push(manager.submit(text, undefined, async () => ({ text, sessionId: "fixture", sessionFile: "fixture" })));
            accepted.push(text);
          } catch (error) {
            assert.match((error as Error).message, /launch limit reached/);
          }
        }));
        await run(async () => {
          if (prefix) {
            assert.equal(await session[automated]("first"), "queued");
            assert.equal(await session[automated]("second"), "queued");
          }
          await enqueueAutomation("alias for X", "X", automated);
          assert.equal(await session[handled]("X"), "handled");
        });
        // A delayed second input could have queued behind automation.
        const count = prefix ? 2 : 1;
        assert.deepEqual(accepted, ["start", "first", "second"].slice(0, count));
        assert.deepEqual(deliveries, [
          ["start", 1], ...(prefix ? [["first", 2], ["second", count]] : []), ["X", count],
        ]);
        const results = session.sessionManager.getBranch().slice(before).flatMap(entry =>
          entry.type === "custom_message" && entry.customType === "pi-child" ? [(entry.details as { taskId: number }).taskId] : []);
        assert.deepEqual(results, ids);
      });
    }
  }

  // Both hooks can see an empty queue, without a withdrawal between them.
  for (const lane of ["steer", "followUp"] as const) {
    await t.test(`overlapping automation and handled ${lane}`, async () => {
      await run(async () => {
        assert.deepEqual(await Promise.all([
          session.followUp("alias for X", undefined, { source: "extension" }),
          session[lane]("X"),
        ]), ["queued", "handled"]);
      });
      assert.deepEqual(deliveries, [["start", 1], ["X", 1]]);
    });
  }

  await t.test("repeated handled steer is not a resubmission", async () => {
    await run(async () => {
      assert.equal(await session.steer("X"), "handled");
      await session.followUp("Y");
      assert.equal(await session.steer("X"), "handled");
      await enqueueAutomation("alias for X", "X", "steer");
      await session.followUp("Z");
    });
    // X could also be a genuine steer with automation still due at Y.
    assert.deepEqual(deliveries, [["start", 1], ["X", 1], ["Y", 1], ["Z", 2]]);
  });

  await t.test("an older delayed hook can fill the queue instead of the latest input", async () => {
    await run(async () => {
      const older = session.followUp("delayed");
      assert.equal(await session.followUp("X"), "handled");
      delayed.resolve();
      assert.equal(await older, "queued");
      await enqueueAutomation("alias for X", "X");
    });
    // Both user markers saw empty; Pi doesn't say which one filled it.
    assert.deepEqual(deliveries, [["start", 1], ["delayed", 1], ["X", 1]]);
  });

  await t.test("a delayed input can queue behind later automation", async () => {
    delayed = Promise.withResolvers<void>();
    await run(async () => {
      assert.equal(await session.followUp("X"), "handled");
      const older = session.followUp("delayed");
      await enqueueAutomation("alias for X", "X");
      delayed.resolve();
      assert.equal(await older, "queued");
    });
    assert.deepEqual(deliveries, [["start", 1], ["X", 1], ["delayed", 1]]);
  });

  await t.test("clearing the queue during a rewrite removes the message ahead of automation", async () => {
    delayed = Promise.withResolvers<void>();
    await run(async () => {
      await session.followUp("P");
      assert.equal(await session.followUp("X"), "handled");
      const alias = session.followUp("delayed alias", undefined, { source: "extension" });
      await rewriting.promise;
      assert.deepEqual(session.clearQueue().followUp, ["P"]);
      delayed.resolve();
      assert.equal(await alias, "queued");
    });
    assert.deepEqual(deliveries, [["start", 1], ["X", 1]]);
  });

  await t.test("a refill after clearQueue is not proof of a pending handled user", async () => {
    delayed = Promise.withResolvers<void>();
    rewriting = Promise.withResolvers<void>();
    await run(async () => {
      assert.equal(await session.followUp("X"), "handled");
      await session.followUp("P");
      const alias = session.followUp("delayed alias", undefined, { source: "extension" });
      await rewriting.promise;
      assert.deepEqual(session.clearQueue().followUp, ["P"]);
      delayed.resolve();
      assert.equal(await alias, "queued");
      await session.followUp("Q");
    });
    assert.deepEqual(deliveries, [["start", 1], ["X", 1], ["Q", 1]]);
  });

  await t.test("a rewritten steer can consume the text match of a still-pending follow-up", async t => {
    let turn = 0;
    t.after(automation.on("turn_end", async () => {
      if (++turn === 1) {
        assert.equal(await session.steer("X"), "handled");
        await session.followUp("rewritten");
        await session.steer("original");
      } else if (turn === 2) {
        await enqueueAutomation("alias for X", "X", "steer");
      }
    }));
    await run(async () => {});
    assert.deepEqual(deliveries, [["start", 1], ["rewritten", 2], ["X", 2], ["rewritten", 2]]);
  });

  for (const automate of [false, true]) {
    await t.test(`overtaken follow-up queues late, automated steer: ${automate}`, async t => {
      delayed = Promise.withResolvers<void>();
      let older: Promise<unknown>;
      t.after(automation.on("message_start", async ({ message }) => {
        if (message.role !== "user" || typeof message.content === "string" ||
            !message.content.some(part => part.type === "text" && part.text === "overtook")) return;
        delayed.resolve();
        assert.equal(await older, "queued");
        assert.equal(await session.steer("X"), "handled");
        if (automate) await enqueueAutomation("alias for X", "X", "steer");
      }));
      await run(async () => {
        older = session.followUp("delayed");
        await session.followUp("overtook");
      });
      // Without automation the late input is identifiable. Otherwise X
      // could have been genuine with the rewritten steer still to come.
      assert.deepEqual(deliveries, automate
        ? [["start", 1], ["overtook", 2], ["X", 2], ["delayed", 2]]
        : [["start", 1], ["overtook", 2], ["delayed", 3]]);
    });
  }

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

  // Exactly the same markers and deliveries whether X or B was handled.
  // This also holds when overlapping hooks both see an empty queue.
  // Neither X nor B can safely renew the budget; C is still identifiable.
  handleAutomation = false;
  for (aliasTarget of ["X", "B"]) {
    for (const prefix of [false, true]) {
      for (const trailing of [false, true]) {
        await run(async () => {
          if (prefix) assert.equal(await session.followUp("first"), "queued");
          if (aliasTarget === "X") {
            assert.equal(await session.followUp("X"), "handled");
            await enqueueAutomation("alias for X", "X");
            assert.equal(await session.followUp("B"), "queued");
          } else {
            assert.deepEqual(await Promise.all([
              session.followUp("X"),
              session.followUp("alias for X", undefined, { source: "extension" }),
            ]), ["queued", "queued"]);
            assert.equal(await session.followUp("B"), "handled");
          }
          if (trailing) assert.equal(await session.followUp("C"), "queued");
        });
        const count = prefix ? 2 : 1;
        assert.deepEqual(deliveries, [
          ["start", 1], ...(prefix ? [["first", 2]] : []), ["X", count], ["B", count], ...(trailing ? [["C", count + 1]] : []),
        ]);
      }
    }
  }
  aliasTarget = "X";

  for (const intervening of [false, true]) {
    await run(async () => {
      await session.followUp("first");
      assert.equal(await session.followUp("X"), "handled");
      if (intervening) assert.equal(await session.followUp("swallowed"), "handled");
      await enqueueAutomation("alias for X", "X");
    });
    assert.deepEqual(deliveries, [["start", 1], ["first", 2], ["X", 2]]);
  }

  // Identical deliveries alone don't tell us which hook finished first.
  // A later distinct user input is still identifiable.
  await run(async () => {
    await session.followUp("first");
    await session.followUp("second");
    await enqueueAutomation("alias for duplicate", "duplicate");
    await session.followUp("duplicate");
    await session.followUp("tail");
  });
  assert.deepEqual(deliveries, [["start", 1], ["first", 2], ["second", 2], ["duplicate", 2], ["duplicate", 2], ["tail", 3]]);

  // A handled steer can leave the same stale marker ahead of follow-ups.
  await run(async () => {
    await session.steer("first");
    assert.equal(await session.steer("X"), "handled");
    await enqueueAutomation("alias for X", "X");
  });
  assert.deepEqual(deliveries, [["start", 1], ["first", 2], ["X", 2]]);

  // Even two remaining deliveries don't identify which came first. The
  // extension can queue a rewrite to "second" before the user's hook ends.
  for (aliasTarget of ["X", "second"]) {
    delayed = Promise.withResolvers<void>();
    await run(async () => {
      await session.followUp("first");
      if (aliasTarget === "second") delayText = "second";
      const second = session.followUp("second");
      if (aliasTarget === "X") await second;
      await enqueueAutomation("alias for X", aliasTarget);
      delayed.resolve();
      assert.equal(await second, "queued");
    });
    assert.deepEqual(deliveries, [["start", 1], ["first", 2], ["second", 2], [aliasTarget, 2]]);
  }
  aliasTarget = "X";

  // With no intervening delivery the user was already queued ahead of automation.
  await run(async () => {
    await session.followUp("second");
    await enqueueAutomation("alias for X", "X");
  });
  assert.deepEqual(deliveries, [["start", 1], ["second", 2], ["X", 2]]);

  for (const input of ["duplicate", "alias for duplicate"]) {
    await run(async () => {
      await Promise.all([
        session.followUp(input, undefined, { source: "extension" }),
        session.followUp("duplicate"),
      ]);
    });
    assert.deepEqual(deliveries, [["start", 1], ["duplicate", 1], ["duplicate", 1]]);

    await run(async () => {
      await enqueueAutomation(input, "duplicate");
      assert.equal(await session.followUp("duplicate"), "queued");
    });
    assert.deepEqual(deliveries, [["start", 1], ["duplicate", 1], ["duplicate", 2]]);
  }

  // Reverse the actual delivery order without changing either input marker.
  delayed = Promise.withResolvers<void>();
  await run(async () => {
    delayText = "duplicate";
    const older = session.followUp("duplicate", undefined, { source: "extension" });
    assert.equal(await session.followUp("duplicate"), "queued");
    delayed.resolve();
    assert.equal(await older, "queued");
  });
  assert.deepEqual(deliveries, [["start", 1], ["duplicate", 1], ["duplicate", 1]]);

  for (const [first, second] of [["extension", "rpc"], ["rpc", "extension"], ["rpc", "rpc"]] as const) {
    await run(async () => {
      await Promise.all([
        session.followUp("A", undefined, { source: first }),
        session.followUp("B", undefined, { source: second }),
      ]);
    });
    const count = first === "rpc" && second === "rpc" ? 2 : 1;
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

  // At B, a withdrawn "continue" and a delayed one still waiting behind
  // automated B are indistinguishable. Neither submission was observed alone.
  handleAutomation = false;
  for (aliasTarget of ["X", "B"]) {
    delayed = Promise.withResolvers<void>();
    await run(async () => {
      delayText = aliasTarget === "B" ? "continue" : undefined;
      const older = session.followUp("continue");
      if (aliasTarget === "X") {
        await older;
        session.clearQueue();
      }
      await session.followUp("continue");
      assert.equal(await session.followUp("B"), aliasTarget === "B" ? "handled" : "queued");
      await enqueueAutomation("alias for X", aliasTarget);
      delayed.resolve();
      await older;
    });
    assert.deepEqual(deliveries, [["start", 1], ["continue", 1], ["B", 1], [aliasTarget === "B" ? "continue" : "X", 1]]);
  }
  aliasTarget = "X";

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
    const distinct = second === "B";
    assert.deepEqual(deliveries, [["start", 1], ["A", 1], [distinct ? "B" : "duplicate", 1], ["duplicate", distinct ? 2 : 1]]);
  }

  // A drain doesn't resolve whether X was handled or is still in a hook.
  for (aliasTarget of ["X", "B"]) {
    delayed = Promise.withResolvers<void>();
    delayText = aliasTarget === "B" ? "X" : undefined;
    const queueAfterDrain = session.subscribe(event => {
      if (event.type === "message_start" && event.message.role === "user" && deliveries.at(-1)?.[0] === "drain") {
        delayed.resolve();
        void session.followUp("alias for X", undefined, { source: "extension" });
        void session.followUp("B");
      }
    });
    await run(async () => {
      await session.followUp("drain");
      if (delayText) void session.followUp("X");
      else assert.equal(await session.followUp("X"), "handled");
    });
    queueAfterDrain();
    assert.deepEqual(deliveries, [["start", 1], ["drain", 2], ["X", 2], ["B", 2]]);
  }
  delayText = undefined;
  aliasTarget = "X";
  delayed = Promise.withResolvers<void>();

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
