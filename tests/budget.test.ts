import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { AgentSession, createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type ExtensionAPI, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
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
  let beforeDelivery: (() => Promise<void>) | undefined;
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, extensionFactories: [
    pi => {
      pi.on("message_start", ({ message }) => {
        if (message.role === "user" && typeof message.content !== "string" &&
            message.content.some(part => part.type === "text" && part.text === "X")) return beforeDelivery?.();
      });
    },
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
        if (event.text === "delayed handled") {
          rewriting.resolve();
          return delayed.promise.then(() => ({ action: "handled" as const }));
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
    sessionManager: SessionManager.inMemory(dir) });
  t.after(() => session.dispose());
  const errors: string[] = [];
  const bind = () => session.bindExtensions({ onError: error => errors.push(error.error) });
  const methods = () => {
    const { prompt, steer, followUp, getActiveToolNames } = AgentSession.prototype;
    return { prompt, steer, followUp, getActiveToolNames };
  };
  const original = methods();
  const retained = session.followUp.bind(session);
  const retainedPrompt = session.prompt.bind(session);
  const preflight = (target = session) => [target.extensionRunner.invalidate, Reflect.get(target, "_preparePrompt"),
    Reflect.get(target, "_queueUserInput"), Reflect.get(target, "_startRun"), Reflect.get(target, "_queuePrompt")];
  const originalPreflight = preflight();
  await Promise.all([bind(), bind()]);
  assert.ok(session.getActiveToolNames().includes("bash"));
  await t.test("rebinding and disposing a second view of the same transcript leave this session intact", async () => {
    const observed = preflight();
    assert.notDeepEqual(observed, originalPreflight);
    await bind();
    assert.deepEqual(preflight(), observed);
    const otherLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, extensionFactories: [piChild] });
    await otherLoader.reload();
    const { session: other } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader: otherLoader,
      settingsManager, sessionManager: SessionManager.inMemory(dir, undefined, [session.sessionManager.getHeader()!]) });
    const disposeOther = other.dispose.bind(other);
    const originalOther = preflight(other);
    try {
      await other.bindExtensions({});
      await other.followUp("automated", undefined, { source: "extension" });
      assert.equal(other.sessionId, session.sessionId);
      assert.ok(other.getActiveToolNames().includes("bash"));
      assert.deepEqual(methods(), original);
    } finally {
      disposeOther();
    }
    assert.deepEqual(preflight(other), originalOther);
    assert.deepEqual(preflight(), observed);
    assert.deepEqual(methods(), original);
  });
  await t.test("rebind replaces the TUI without reinstalling submission hooks", async () => {
    const status = new Map<string, string | undefined>();
    for (const key of ["first", "second"]) {
      const uiContext = {
        theme: { bold: (s: string) => s, fg: (_color: string, s: string) => s },
        setWidget() {},
        setStatus(_key: string, value?: string) { status.set(key, value); },
      } as unknown as ExtensionUIContext;
      await session.bindExtensions({ mode: "tui", uiContext });
      assert.ok(status.get(key));
    }
    assert.equal(status.get("first"), undefined);
    await session.bindExtensions({ mode: "print" });
    assert.equal(status.get("second"), undefined);
  });
  let abortNext = false;
  session.agent.streamFunction = model => {
    const stream = createAssistantMessageEventStream();
    const counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    const message: AssistantMessage = {
      role: "assistant", content: [{ type: "text", text: "done" }], api: model.api, provider: model.provider,
      model: model.id, timestamp: Date.now(), stopReason: "stop",
      usage: { ...counts, totalTokens: 0, cost: counts },
    };
    if (abortNext) {
      abortNext = false;
      void session.abort();
      stream.push({ type: "error", reason: "aborted", error: { ...message, stopReason: "aborted" } });
    } else stream.push({ type: "done", reason: "stop", message });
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
  async function run(whileStarting: () => Promise<void>, prompt = "start") {
    deliveries.length = 0;
    resets.mock.resetCalls();
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    gate = { started, resume };
    const completion = session.prompt(prompt, { source: "rpc" });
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

  function sharesBudget(...texts: string[]) {
    assert.deepEqual(deliveries, ["start", ...texts].map(text => [text, 1]));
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

  await t.test("initial prompt can hide a queued copy from pending-message observations", async t => {
    let queued = false;
    t.after(automation.on("turn_end", async () => {
      if (!queued) {
        queued = true;
        await session.followUp("Q");
      }
    }));
    await run(async () => {
      await enqueueAutomation("start", "start");
      aliasTarget = "start";
      assert.equal(await session.followUp("start"), "handled");
      aliasTarget = "X";
    });
    sharesBudget("start", "Q");
  });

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
    if (observed) assert.deepEqual(deliveries, [["start", 1], ["genuine resubmission", 2], ["another follow-up", 3]]);
    else sharesBudget("genuine resubmission", "another follow-up");
  }

  await run(async () => {
    await session.followUp("original");
    session.clearQueue();
    await enqueueAutomation("alias", "original");
  });
  assert.deepEqual(deliveries, [["start", 1], ["original", 1]]);

  async function checkBudget(name: string, prepare: () => Promise<void>, expected: [string, number][],
    afterSettlement?: () => Promise<void>, probe: "user" | "assistant" = "user") {
    await t.test(name, async t => {
      const before = session.sessionManager.getBranch().length;
      const accepted: string[] = [];
      const denied: string[] = [];
      const ids: number[] = [];
      const previous = resets.mock.calls.at(-1)?.this;
      // Probe after delivery when testing what the responding assistant can spend.
      t.after(session.subscribe(event => {
        if (event.type !== "message_start" || event.message.role !== probe) return;
        const manager = (resets.mock.calls[0]?.this ?? previous) as Manager<unknown>;
        const text = deliveries.at(-1)![0];
        try {
          ids.push(manager.submit(text, undefined, async () => ({ text, sessionId: "fixture", sessionFile: "fixture" })));
          accepted.push(text);
        } catch (error) {
          assert.match((error as Error).message, /launch limit reached/);
          denied.push(text);
        }
      }));
      await run(prepare, expected[0][0]);
      await afterSettlement?.();
      if (probe === "assistant") assert.ok(denied.includes("X"), "the assistant responding to X must hit the launch limit");
      assert.deepEqual(accepted, expected.filter(([, count], i) => count > (expected[i - 1]?.[1] ?? 0)).map(([text]) => text));
      assert.deepEqual(deliveries, expected);
      const results = session.sessionManager.getBranch().slice(before).flatMap(entry =>
        entry.type === "custom_message" && entry.customType === "pi-child" ? [(entry.details as { taskId: number }).taskId] : []);
      assert.deepEqual(results, ids);
    });
  }

  for (const [automated, handled] of [["followUp", "steer"], ["followUp", "followUp"], ["steer", "steer"]] as const) {
    for (const prefix of [[], ["first", "second"]]) {
      await checkBudget(`${automated} rewritten to handled ${handled} after ${prefix.length} genuine inputs`, async () => {
        for (const text of prefix) assert.equal(await session[automated](text), "queued");
        await enqueueAutomation("alias for X", "X", automated);
        assert.equal(await session[handled]("X"), "handled");
      }, ["start", ...prefix, "X"].map(text => [text, 1]));
    }
  }

  await checkBudget("two genuine follow-ups renew the budget independently", async () => {
    await session.followUp("first");
    await session.followUp("second");
  }, [["start", 1], ["first", 2], ["second", 3]]);

  await checkBudget("refill hides withdrawal of the only confirmed user", async () => {
    delayed = Promise.withResolvers<void>();
    rewriting = Promise.withResolvers<void>();
    handleAutomation = true;
    assert.equal(await session.followUp("X"), "queued");
    handleAutomation = false;
    const alias = session.followUp("delayed alias", undefined, { source: "extension" });
    await rewriting.promise;
    assert.deepEqual(session.clearQueue().followUp, ["X"]);
    delayed.resolve();
    assert.equal(await alias, "queued");
    await session.followUp("Q");
  }, [["start", 1], ["X", 1], ["Q", 1]]);

  for (const overtaking of [["D"], ["D", "E"]]) {
    await checkBudget(`delayed automation overtaken by ${overtaking.join(", ")}`, async () => {
      delayed = Promise.withResolvers<void>();
      rewriting = Promise.withResolvers<void>();
      const alias = session.followUp("delayed alias", undefined, { source: "extension" });
      await rewriting.promise;
      for (const text of overtaking) assert.equal(await session.followUp(text), "queued");
      assert.equal(await session.followUp("X"), "handled");
      delayed.resolve();
      assert.equal(await alias, "queued");
    }, ["start", ...overtaking, "X"].map(text => [text, 1]));
  }

  await checkBudget("an empty queue during delivery is not a withdrawal", async () => {
    await enqueueAutomation("alias for X", "X");
    assert.equal(await session.followUp("X"), "handled");
    beforeDelivery = async () => {
      assert.equal(session.pendingMessageCount, 0);
      assert.equal(await session.followUp("C"), "queued");
    };
  }, [["start", 1], ["X", 1], ["C", 1]]);
  beforeDelivery = undefined;

  await run(async () => {
    await enqueueAutomation("continue", "continue");
    abortNext = true;
  });
  assert.equal(session.pendingMessageCount, 1);
  await checkBudget("aborting preserves the source of a surviving follow-up", async () => {
    assert.equal(await session.followUp("continue"), "queued");
  }, [["start", 1], ["continue", 1], ["continue", 2]]);

  await run(async () => {
    await enqueueAutomation("start", "start");
    abortNext = true;
  });
  assert.equal(session.pendingMessageCount, 0);
  await checkBudget("abort preserves a follow-up hidden by the initial prompt", async () => {
    aliasTarget = "start";
    assert.equal(await session.followUp("start"), "handled");
    aliasTarget = "X";
  }, [["go", 1], ["start", 1]]);

  delayed = Promise.withResolvers<void>();
  rewriting = Promise.withResolvers<void>();
  const idleAutomation = session.prompt("delayed alias", { source: "extension", streamingBehavior: "followUp" });
  await rewriting.promise;
  await checkBudget("an idle prompt can queue when its rewrite finishes during a run", async () => {
    assert.equal(await session.followUp("X"), "handled");
    delayed.resolve();
    await idleAutomation;
  }, [["start", 0], ["X", 0]]);

  await session.prompt("swallowed");
  await checkBudget("a handled idle user prompt does not taint genuine follow-ups", async () => {
    await session.followUp("first");
    await session.followUp("second");
  }, [["start", 1], ["first", 2], ["second", 3]]);

  await run(async () => {
    await enqueueAutomation("withdrawn", "withdrawn");
    session.clearQueue();
    abortNext = true;
  });
  await checkBudget("clearing before abort leaves no stale automation", async () => {
    await session.followUp("Q");
    await session.followUp("R");
  }, [["start", 1], ["Q", 2], ["R", 3]]);

  for (const outcome of ["queued", "handled"]) {
    await run(async () => {
      assert.equal(await retained(outcome === "queued" ? "automated" : "swallowed", undefined,
        { source: "extension" }), outcome);
    });
    await checkBudget(`a pre-bound SDK follow-up that was ${outcome} leaves no stale uncertainty`, async () => {
      assert.equal(await session.followUp("Y"), "queued");
    }, [["start", 1], ["Y", 2]]);
  }

  for (const outcome of ["handled", "rejected", "rejected pre-bound"]) {
    delayed = Promise.withResolvers<void>();
    rewriting = Promise.withResolvers<void>();
    let held: Promise<unknown>;
    await run(async () => {
      const prompt = outcome === "rejected pre-bound" ? retainedPrompt : session.prompt.bind(session);
      held = outcome === "handled"
        ? session.followUp("delayed handled", undefined, { source: "extension" })
        : prompt("delayed alias", { source: "extension" });
      await rewriting.promise;
      abortNext = true;
    });
    await checkBudget(`a carried input that is ${outcome} cannot suppress a genuine follow-up`, async () => {
      delayed.resolve();
      if (outcome === "handled") assert.equal(await held, "handled");
      else await assert.rejects(held, /already processing/);
      assert.equal(await session.followUp("Y"), "queued");
    }, [["start", 1], ["Y", 2]]);
  }

  delayed = Promise.withResolvers<void>();
  rewriting = Promise.withResolvers<void>();
  let swallowed: Promise<unknown>;
  await run(async () => {
    swallowed = session.followUp("delayed handled", undefined, { source: "extension" });
    await rewriting.promise;
    abortNext = true;
  });
  const afterD = automation.on("message_start", async ({ message }) => {
    if (message.role !== "user" || typeof message.content === "string" ||
        !message.content.some(part => part.type === "text" && part.text === "D")) return;
    delayed.resolve();
    assert.equal(await swallowed, "handled");
    assert.equal(await session.followUp("Y"), "queued");
  });
  await checkBudget("a handled rewrite retires its share of a mixed delivery count", async () => {
    assert.equal(await session.followUp("D"), "queued");
  }, [["start", 1], ["D", 1], ["Y", 2]]);
  afterD();

  await t.test("a surviving automated follow-up cannot suppress a pre-bound user prompt", async () => {
    await run(async () => {
      await enqueueAutomation("survivor", "survivor");
      abortNext = true;
    });
    assert.equal(session.pendingMessageCount, 1);
    deliveries.length = 0;
    resets.mock.resetCalls();
    await retainedPrompt("start", { source: "rpc" });
    sharesBudget("survivor");
  });

  await t.test("an automated follow-up completing idle cannot block a pre-bound user prompt", async () => {
    delayed = Promise.withResolvers<void>();
    rewriting = Promise.withResolvers<void>();
    let held!: Promise<unknown>;
    await run(async () => {
      held = session.followUp("delayed alias", undefined, { source: "extension" });
      await rewriting.promise;
      abortNext = true;
    });
    delayed.resolve();
    assert.equal(await held, "queued");
    resets.mock.resetCalls();
    deliveries.length = 0;
    await retainedPrompt("start", { source: "rpc" });
    sharesBudget("X");
  });

  delayed = Promise.withResolvers<void>();
  rewriting = Promise.withResolvers<void>();
  const idleRejected = retainedPrompt("delayed alias", { source: "extension" });
  await rewriting.promise;
  await run(async () => { abortNext = true; });
  await checkBudget("a pre-bound prompt submitted idle and rejected later leaves no marker", async () => {
    delayed.resolve();
    await assert.rejects(idleRejected, /already processing/);
    assert.equal(await session.followUp("Y"), "queued");
  }, [["start", 1], ["Y", 2]]);

  await t.test("a pre-bound user prompt scheduled at settlement cannot inherit automation", async () => {
    const next = Promise.withResolvers<void>();
    const off = automation.on("agent_settled", () => {
      off();
      setImmediate(() => next.resolve(retainedPrompt("start", { source: "rpc" })));
    });
    resets.mock.resetCalls();
    deliveries.length = 0;
    await session.prompt("automated", { source: "extension" });
    await next.promise;
    assert.deepEqual(deliveries, [["automated", 0], ["start", 1]]);
  });

  await t.test("failed idle model preflight cannot suppress a genuine user prompt", async t => {
    delayed = Promise.withResolvers<void>();
    rewriting = Promise.withResolvers<void>();
    let held!: Promise<void>;
    await run(async () => {
      held = retainedPrompt("delayed alias", { source: "extension" });
      await rewriting.promise;
      abortNext = true;
    });
    t.mock.method(session.modelRuntime, "hasConfiguredAuth", () => false);
    t.mock.method(session.modelRuntime, "checkAuth", async () => undefined);
    delayed.resolve();
    await assert.rejects(held, /Authentication failed|No API key/);
    t.mock.restoreAll();
    resets.mock.resetCalls();
    deliveries.length = 0;
    await retainedPrompt("start", { source: "rpc" });
    sharesBudget();
  });

  await t.test("an automated idle start leaves no marker ahead of a genuine follow-up", async t => {
    const images: unknown[] = [];
    t.after(automation.on("before_agent_start", event => {
      if (event.messageType === "user" && event.prompt === "X") images.push(event.images);
    }));
    delayed = Promise.withResolvers<void>();
    rewriting = Promise.withResolvers<void>();
    let held!: Promise<void>;
    await run(async () => {
      held = retainedPrompt("delayed alias", { source: "extension", streamingBehavior: "followUp" });
      await rewriting.promise;
      abortNext = true;
    });
    resets.mock.resetCalls();
    deliveries.length = 0;
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    gate = { started, resume };
    delayed.resolve();
    await started.promise;
    try {
      assert.equal(await session.followUp("Y"), "queued");
    } finally {
      resume.resolve();
      await held;
    }
    assert.deepEqual(images, [undefined]);
    assert.deepEqual(deliveries, [["X", 0], ["Y", 1]]);
  });

  // The no-lane prompt and the follow-up are both inside input hooks at
  // abort. Finishing one must not retire the other's share of a mixed group.
  const releasePrompt = Promise.withResolvers<void>();
  delayed = releasePrompt;
  rewriting = Promise.withResolvers<void>();
  let handledPrompt: Promise<void>;
  let automatedX: Promise<unknown>;
  await run(async () => {
    handledPrompt = session.prompt("delayed handled", { source: "extension" });
    await rewriting.promise;
    delayed = Promise.withResolvers<void>();
    rewriting = Promise.withResolvers<void>();
    automatedX = session.followUp("delayed alias", undefined, { source: "extension" });
    await rewriting.promise;
    assert.equal(await session.followUp("D"), "queued");
    abortNext = true;
  });
  assert.equal(session.pendingMessageCount, 1);
  const releaseAfterD = automation.on("message_start", async ({ message }) => {
    if (message.role !== "user" || typeof message.content === "string" ||
        !message.content.some(part => part.type === "text" && part.text === "D")) return;
    releasePrompt.resolve();
    await handledPrompt;
    assert.equal(await session.followUp("X"), "handled");
    delayed.resolve();
    assert.equal(await automatedX, "queued");
  });
  await checkBudget("a handled prompt cannot erase another carried rewrite", async () => {},
    [["start", 1], ["D", 1], ["X", 1]]);
  releaseAfterD();

  for (const boundary of ["settlement", "settlement and reload", "empty abort", "overtaking user"]) {
    delayed = Promise.withResolvers<void>();
    rewriting = Promise.withResolvers<void>();
    let held: Promise<unknown>;
    await run(async () => {
      held = retained("delayed alias", undefined, { source: "extension" });
      await rewriting.promise;
      if (boundary === "overtaking user") assert.equal(await session.followUp("D"), "queued");
      abortNext = boundary === "empty abort";
    });
    assert.equal(session.pendingMessageCount, 0);
    if (boundary === "overtaking user") sharesBudget("D");
    if (boundary === "settlement and reload") await session.reload();
    await checkBudget(`a hook still rewriting after ${boundary} can queue in the next run`, async () => {
      assert.equal(await session.followUp("X"), "handled");
      delayed.resolve();
      assert.equal(await held, "queued");
    }, [["start", 1], ["X", 1]], undefined, "assistant");
  }

  delayed = Promise.withResolvers<void>();
  rewriting = Promise.withResolvers<void>();
  let heldPrompt: Promise<void>;
  const dispositions: string[] = [];
  await run(async () => {
    heldPrompt = session.prompt("delayed alias", { source: "extension", streamingBehavior: "followUp",
      preflightResult: result => dispositions.push(result) });
    await rewriting.promise;
  });
  await checkBudget("a carried extension prompt can queue and reports its disposition once", async () => {
    assert.equal(await session.followUp("X"), "handled");
    delayed.resolve();
    await heldPrompt;
    assert.deepEqual(dispositions, ["queued"]);
  }, [["start", 1], ["X", 1]]);

  delayed = Promise.withResolvers<void>();
  rewriting = Promise.withResolvers<void>();
  await checkBudget("a delayed extension prompt starts idle after a handled user prompt", async () => {
    heldPrompt = session.prompt("delayed alias", { source: "extension", streamingBehavior: "followUp" });
    await rewriting.promise;
  }, [["start", 1], ["X", 1]], async () => {
    await session.prompt("X");
    assert.equal(session.isIdle, true);
    delayed.resolve();
    await heldPrompt;
  });
  delayed = Promise.withResolvers<void>();
  rewriting = Promise.withResolvers<void>();
  await checkBudget("a pre-bound delayed prompt starting idle still cannot borrow a handled user input", async () => {
    heldPrompt = retainedPrompt("delayed alias", { source: "extension", streamingBehavior: "followUp" });
    await rewriting.promise;
  }, [["start", 1], ["X", 1]], async () => {
    await session.prompt("X");
    delayed.resolve();
    await heldPrompt;
  });
  await checkBudget("a later genuine prompt and follow-up still reset independently", async () => {
    assert.equal(await session.followUp("genuine"), "queued");
  }, [["start", 1], ["genuine", 2]]);

  for (const custom of [false, true]) {
    delayed = Promise.withResolvers<void>();
    rewriting = Promise.withResolvers<void>();
    resets.mock.resetCalls();
    deliveries.length = 0;
    const idle = session.prompt("delayed alias", { source: "extension", streamingBehavior: "followUp" });
    await rewriting.promise;
    if (custom) {
      const started = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      gate = { started, resume };
      const runCustom = session.sendCustomMessage({ customType: "trigger", content: "go", display: false, details: {} },
        { triggerTurn: true });
      await started.promise;
      assert.equal(await session.followUp("X"), "handled");
      delayed.resolve();
      await idle;
      resume.resolve();
      await runCustom;
    } else {
      await session.prompt("X");
      delayed.resolve();
      await idle;
    }
    assert.deepEqual(deliveries, [["X", 0]]);
  }
  delayed = Promise.withResolvers<void>();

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
    sharesBudget("X", "Y", "Z");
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
    rewriting = Promise.withResolvers<void>();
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
    sharesBudget("first", "X");
  }

  // Exactly the same markers and deliveries whether X or B was handled.
  // This also holds when overlapping hooks both see an empty queue.
  // A handled input leaves the source unresolved even when C arrives.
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
        sharesBudget(...(prefix ? ["first"] : []), "X", "B", ...(trailing ? ["C"] : []));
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
    sharesBudget("first", "X");
  }

  // Identical deliveries alone don't tell us which hook finished first.
  // A distinct tail submitted in the same batch doesn't prove order either.
  await run(async () => {
    await session.followUp("first");
    await session.followUp("second");
    await enqueueAutomation("alias for duplicate", "duplicate");
    await session.followUp("duplicate");
    await session.followUp("tail");
  });
  sharesBudget("first", "second", "duplicate", "duplicate", "tail");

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
    sharesBudget("first", "second", aliasTarget);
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
    if (first === "rpc" && second === "rpc") assert.deepEqual(deliveries, [["start", 1], ["A", 2], ["B", 3]]);
    else sharesBudget("A", "B");
  }

  // Once every ambiguous input has delivered, a new user is identifiable
  // even before the current run settles.
  const afterPair = session.subscribe(event => {
    if (event.type === "message_start" && event.message.role === "user" && deliveries.at(-1)?.[0] === "B") {
      void session.followUp("fresh");
    }
  });
  await run(async () => {
    await Promise.all([session.followUp("A", undefined, { source: "extension" }), session.followUp("B")]);
  });
  afterPair();
  assert.deepEqual(deliveries, [["start", 1], ["A", 1], ["B", 1], ["fresh", 2]]);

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
    sharesBudget("A", second === "B" ? "B" : "duplicate", "duplicate");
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
  for (const stage of ["input", "auth"]) {
    await t.test(`reloading during ${stage} preserves the original prompt images`, async t => {
      delayed = Promise.withResolvers<void>();
      rewriting = Promise.withResolvers<void>();
      if (stage === "auth") {
        t.mock.method(session.modelRuntime, "hasConfiguredAuth", () => false);
        t.mock.method(session.modelRuntime, "checkAuth", async () => {
          rewriting.resolve();
          await delayed.promise;
          return { ok: true };
        });
      }
      const images = stage === "auth" ? [] : undefined;
      const held = session.prompt(stage === "auth" ? "after auth" : "delayed alias", { source: "extension", images });
      await rewriting.promise;
      t.mock.restoreAll();
      await session.reload();
      resets.mock.resetCalls();
      await session.prompt("X"); // Handled, not a credit for the delayed extension prompt.
      const seen: unknown[] = [];
      t.after(automation.on("before_agent_start", event => {
        if (event.messageType === "user") seen.push(event.images);
      }));
      delayed.resolve();
      await held;
      assert.equal(seen.length, 1);
      assert.equal(seen[0], images);
      assert.equal(resets.mock.callCount(), 0);
    });
  }
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.deepEqual(preflight(), originalPreflight);
});
