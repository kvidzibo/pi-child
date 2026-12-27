import { hash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerSources } from "./context.ts";
import { stopShells } from "./shells.cjs";
import { monotonicMs, toolLabel } from "./stalls.ts";
import { activeTools } from "./submissions.ts";
import { UsageCounter } from "./usage.ts";

type Route = Pick<NonNullable<ExtensionContext["model"]>, "provider" | "api" | "baseUrl">;

export async function endpointFingerprint(ctx: ExtensionContext, { provider, api, baseUrl }: Route) {
  if (!api || typeof baseUrl !== "string") return;
  try {
    // Pi can override a model's URL during authentication. Keep both URLs out of the environment and errors.
    const auth = await ctx.modelRegistry.getProviderAuth(provider);
    return hash("sha256", JSON.stringify([provider, api, baseUrl, auth?.auth.baseUrl || baseUrl]));
  } catch {
    // Pi continues on input handler exceptions. Return an explicit failure instead.
    return undefined;
  }
}

// Distinguish a closed gate from an unrelated worker failure if startup reports were lost.
export const startupAckTimeoutExit = 78;
const startupAckError = "Child startup acknowledgement missing. Run /reload in the parent session and try again.";

// The parent enforces cancellation and the deadline, so never outlive it.
// IPC can disconnect while the parent is alive; the lifeline cannot.
function watchParent(pi: ExtensionAPI) {
  const fd = Number(process.env.PI_CHILD_LIFELINE_FD);
  delete process.env.PI_CHILD_LIFELINE_FD; // A session reload runs the guard again.
  if (!fd) return;
  const state = new Int32Array(new SharedArrayBuffer(8)); // Parent gone, TERM handled.
  new Worker(new URL("./lifeline.cjs", import.meta.url), {
    workerData: { fd, deadline: Number(process.env.PI_CHILD_DEADLINE_MS), state },
  }).unref();
  // Pi installs its signal handlers before starting the session.
  pi.on("session_start", () => { state[1] = 1; });
  // Pi may finish its cleanup before helpers that ignore TERM. Another extension
  // may exit without any, and this ends the lifeline before it can clean up.
  process.once("exit", code => {
    if (!state[0]) return;
    if (code !== 0 && code !== 143) stopShells(process.env.PI_CHILD_RUN_ID, process.pid, process.pid);
    process.kill(0, "SIGKILL");
  });
}

// Explicitly loaded only in the worker, even when the parent used -e.
export default function guard(pi: ExtensionAPI) {
  if (!process.env.PI_SUBAGENT_DEPTH) return;
  watchParent(pi);
  process.env.PATH = fileURLToPath(new URL("../bin", import.meta.url)) + delimiter + process.env.PATH;
  registerSources(pi.events, fileURLToPath(import.meta.url), {
    "pi-child-wrap-up": "Wrap-up request",
    "pi-child-deadline": "Deadline warning",
  }, { child_execution: "Execution budget" });
  const wrapUp = { customType: "pi-child-wrap-up", display: false,
    content: "Wrap up now. Do not start any new work or call more tools. Report progress, results and blockers immediately." };
  let requested = false;
  let run: ExtensionContext | undefined;
  const ready = Promise.withResolvers<void>();
  // A startup retry is safe only while this gate is closed. The parent opens
  // it after observing the first turn and disarming its startup deadline.
  const toolsAllowed = Promise.withResolvers<boolean>();
  function control(message: unknown) {
    if (message === "pi-child-started") toolsAllowed.resolve(true);
    if (message === "pi-child-wrap-up" && !requested) {
      requested = true;
      // Custom steering bypasses input handlers. Omit triggerTurn: never start an idle run.
      if (run && !run.isIdle()) pi.sendMessage(wrapUp, { deliverAs: "steer" });
    }
    if (message === "pi-child-run" || requested) ready.resolve();
  }
  let removeGuard: (() => void) | undefined;
  pi.on("session_start", async (_, ctx) => {
    removeGuard ??= guardRequests(ctx);
    if (!process.connected) return;
    process.on("message", control);
    process.once("disconnect", ready.resolve);
    process.send?.("pi-child-ready", error => { if (error) ready.resolve(); });
    await ready.promise;
    process.off("disconnect", ready.resolve);
    process.channel?.unref(); // A message listener would otherwise keep the print worker alive.
  });

  // Print mode sees only the last message. A later agent_settled handler
  // can append bookkeeping, so check the final projection at shutdown.
  let verifiedPrompt = false;
  let answerId: string | undefined;
  let settled = false;
  pi.on("turn_start", () => {
    answerId = undefined;
    settled = false;
  });
  pi.on("turn_end", ({ messageEntryId, message, toolResults, outcome }) => {
    if (verifiedPrompt && outcome === "completed" && !toolResults.length && message.role === "assistant" &&
        message.stopReason === "stop" && !message.content.some(part => part.type === "toolCall")) {
      answerId = messageEntryId;
    }
  });
  pi.on("agent_settled", ({ aborted }) => { settled = !aborted; });
  pi.on("session_shutdown", async ({ reason }, ctx) => {
    removeGuard?.();
    removeGuard = undefined;
    process.off("message", control);
    if (reason !== "quit" || !settled || !answerId) return;
    const { entries } = ctx.sessionManager.buildSessionProjection();
    // Never search for an earlier answer if this turn was removed or superseded.
    const last = entries.findLast(entry => entry.messages.some(m => m.role !== "custom"));
    const message = last?.messages[0];
    if (last?.sourceEntry.id !== answerId || message?.role !== "assistant") return;
    const limit = Number(process.env.PI_CHILD_CAPTURE_LIMIT);
    let text = "";
    for (const block of message.content) {
      if (block.type !== "text") continue;
      text += (block.text + "\n").slice(0, limit - text.length);
      if (text.length >= limit) break;
    }
    if (!text.trim()) return;
    const fd = process.env.PI_CHILD_ANSWER_FD;
    if (fd) writeFileSync(Number(fd), text);
    else if (process.connected) {
      // A parent loaded before an extension update still expects IPC.
      await new Promise<void>(resolve => process.send!({ type: "pi-child-answer", text }, () => resolve()));
    }
  });

  const deadline = Number(process.env.PI_CHILD_DEADLINE_MS);
  const warningSeconds = 120;
  const secondsLeft = () => Math.max(0, Math.ceil((deadline - monotonicMs()) / 1000));
  let warned = false;
  pi.on("before_agent_start", (event, ctx) => {
    // With the legacy rule extension, Pi Context resolves the preset but skips rule injection.
    const fallback = process.env.PI_CHILD_LIGHT_FALLBACK;
    if (fallback && pi.getCommands().some(c => c.source === "extension" && c.name === "pi-model-rules")) {
      event.systemPromptOptions.appendSystemPrompt += " " + fallback;
    }
    const seconds = secondsLeft();
    if (Number.isFinite(seconds)) {
      // Include startup time, but don't tell a short-budget worker to stop before it starts.
      const short = seconds <= warningSeconds;
      warned ||= short;
      event.systemPromptOptions.sections.child_execution =
        `Execution budget: ${seconds}s left at start.` +
        (short ? " Keep work brief and allow time to report partial results." : "");
    }
    if (run) return;
    run = ctx;
    if (requested) return { message: wrapUp };
  });

  // Warn on the next natural model request. Steering a streaming final
  // answer would force another request and risk losing the completed answer.
  pi.on("context", event => {
    if (requested || warned) return;
    const seconds = secondsLeft();
    if (seconds <= warningSeconds) {
      warned = true;
      return { messages: [...event.messages, {
        role: "custom", customType: "pi-child-deadline", display: false, timestamp: Date.now(),
        content: `${seconds}s left before the execution timeout. ` +
          "Wrap up and report partial results and blockers.",
      }] };
    }
  });

  // Pi's native shell timeout stops the command, not the worker. This also
  // covers nested calls (e.g. codemode) and is independent of stall notices.
  const commandTimeout = Number(process.env.PI_CHILD_COMMAND_TIMEOUT);
  if (commandTimeout > 0) {
    pi.on("tool_call", event => {
      if (event.toolName === "bash" || event.toolName === "powershell") {
        event.input.timeout ??= commandTimeout;
      }
    });
  }

  const report = (type: string, id?: string, label?: string) => {
    if (process.connected) process.send?.({ type: "pi-child-activity", event: { type, id, label } }, () => {});
  };
  if (process.env.PI_CHILD_MONITOR === "1") {
    const retryMs = Number(process.env.PI_CHILD_RETRY_MS);
    let timer: NodeJS.Timeout | undefined;
    let toolStarted = false;
    let retiring = false;
    // Make the decision here, never from a silent transcript or the parent's
    // (possibly delayed) view of IPC. Fence late calls before authorizing replay.
    pi.on("turn_start", () => {
      report("model");
      clearTimeout(timer);
      if (retryMs && !toolStarted && !retiring) {
        timer = setTimeout(() => {
          retiring = true;
          report("expired");
        }, retryMs);
      }
    });
    pi.on("message_end", ({ message }) => {
      if (message.role !== "assistant") return;
      clearTimeout(timer);
      report("model-end");
    });
    pi.on("tool_execution_start", event => {
      toolStarted = true;
      clearTimeout(timer);
      report("tool", event.toolCallId, toolLabel(event.toolName, event.args));
    });
    // An older parent can accept activity but never acknowledge startup. Only
    // start the clock when a tool needs permission. The timer keeps the worker
    // alive, and settling the shared gate prevents a late ack reopening it.
    let authorization: Promise<boolean> | undefined;
    async function waitForStartup() {
      const deadline = setTimeout(() => toolsAllowed.resolve(false), 5000);
      const allowed = await toolsAllowed.promise;
      clearTimeout(deadline);
      if (!allowed) {
        // Print mode doesn't forward a blocked tool's reason to the parent.
        console.error(startupAckError);
        process.exitCode = startupAckTimeoutExit;
      }
      return allowed;
    }
    pi.on("tool_call", async () => {
      if (retryMs && !await (authorization ??= waitForStartup())) {
        return { block: true, terminate: true, reason: startupAckError };
      }
      if (retiring) return { block: true, terminate: true, reason: "Model response timed out." };
    });
    pi.on("tool_execution_end", event => report("tool-end", event.toolCallId));
    pi.on("agent_settled", () => { clearTimeout(timer); });
    if (retryMs && process.connected) {
      process.once("disconnect", () => toolsAllowed.resolve(false));
      process.send?.("pi-child-guarded", () => {});
    } else toolsAllowed.resolve(false);
  } else {
    // Count calls even with stall detection disabled, without reporting any arguments.
    pi.on("tool_execution_start", event => report("tool", event.toolCallId));
  }
  // Use the worker's effective window and Pi's estimate, including trailing tool
  // results. A null estimate after compaction clears the pre-compaction reading.
  const counter = new UsageCounter();
  let counted = 0;
  function countUsage(ctx: ExtensionContext) {
    // Worker entries are append-only; compaction changes context, not spend.
    const entries = ctx.sessionManager.getEntries();
    while (counted < entries.length) counter.add(entries[counted++]);
  }
  function reportContext(_event: unknown, ctx: ExtensionContext) {
    if (!process.connected) return;
    countUsage(ctx);
    process.send?.({ type: "pi-child-context", usage: ctx.getContextUsage(), workTokens: counter.workTokens, ...counter.price }, () => {});
  }
  pi.on("turn_end", reportContext);
  pi.on("session_compact", reportContext);
  pi.on("agent_settled", reportContext);

  function reportRejection(ctx: ExtensionContext) {
    if (!process.connected) return;
    // Startup extensions can append usage before Pi creates a transcript.
    try {
      countUsage(ctx);
      const price = counter.price.cost === undefined && !counter.price.partial ? { cost: 0 } : counter.price;
      process.send?.({ type: "pi-child-rejected", tokens: counter.tokens,
        workTokens: counter.workTokens ?? 0, ...price }, () => {});
    } catch {
      // Never let reporting unblock the prompt.
    }
  }

  async function routeError(ctx: ExtensionContext, model: ExtensionContext["model"], thinking: ExtensionContext["thinkingLevel"]) {
    const provider = process.env.PI_CHILD_PROVIDER;
    if (provider && !ctx.modelRegistry.getRegisteredProviderIds().includes(provider)) {
      return "The child must keep the provider extension for " + provider + " enabled.";
    }
    if (!model || model.provider + "/" + model.id !== process.env.PI_CHILD_MODEL ||
        thinking !== process.env.PI_CHILD_THINKING) {
      return "Child could not select the exact configured model and thinking level.";
    }
    const endpoint = await endpointFingerprint(ctx, model);
    if (!endpoint || endpoint !== process.env.PI_CHILD_ENDPOINT) {
      return "Child provider endpoint changed or could not be verified. Check the provider configuration in both directories.";
    }
  }

  function guardRequests(ctx: ExtensionContext) {
    const { session } = activeTools(pi, ctx);
    if (!session) return;
    const { agent } = session;
    const prepare = agent.prepareRequest;
    let dispatched = false;
    // Pi continues after extension handler errors. prepareRequest instead
    // runs on every turn and rejects the request before streamFunction.
    const checked: typeof prepare = async (request, signal) => {
      const update = await prepare?.(request, signal);
      // Virtual models own their internal routing. Pin the selected virtual
      // profile, not the physical model returned by its router.
      const reason = ctx.model?.api === "pi-virtual"
        ? await routeError(ctx, ctx.model, ctx.thinkingLevel)
        : await routeError(ctx, update?.model ?? request.model, update?.thinkingLevel ?? request.thinkingLevel);
      if (reason) {
        if (verifiedPrompt && !dispatched) reportRejection(ctx);
        throw new Error(reason);
      }
      dispatched = true;
      return update ?? undefined;
    };
    agent.prepareRequest = checked;
    return () => {
      if (agent.prepareRequest === checked) agent.prepareRequest = prepare;
    };
  }

  // Compaction sends the task outside prepareRequest, usually before it runs.
  // Skip it on a changed route; the next request then fails with the reason.
  pi.on("session_before_compact", async (_, ctx) => {
    if (await routeError(ctx, ctx.model, ctx.thinkingLevel)) return { cancel: true };
  });

  pi.on("input", async ({ source }, ctx) => {
    function reject(reason: string) {
      console.error(reason);
      // A later extension input can be handled after a paid turn.
      if (!run && source === "interactive") reportRejection(ctx);
      return { action: "handled" } as const;
    }
    const expected = process.env.PI_CONTEXT_FINGERPRINT;
    if (expected) {
      const replies: string[] = [];
      pi.events.emit("pi-context:active-v1", { reply(id: string) { replies.push(id); } });
      if (replies.length !== 1 || replies[0] !== expected) {
        return reject("Child preset changed or Pi Context did not load. Check /pi-child and retry.");
      }
    }
    const reason = await routeError(ctx, ctx.model, ctx.thinkingLevel);
    if (reason) return reject(reason);
    if (!removeGuard) return reject("Child could not verify the model route at dispatch.");
    // Startup extensions can run the model before the print prompt arrives.
    if (source === "interactive") verifiedPrompt = true;
  });
}
