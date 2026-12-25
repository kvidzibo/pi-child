import { hash } from "node:crypto";
import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { monotonicMs, toolLabel } from "./stalls.ts";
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

// Explicitly loaded only in the worker, even when the parent used -e.
export default function guard(pi: ExtensionAPI) {
  if (!process.env.PI_SUBAGENT_DEPTH) return;
  process.env.PATH = fileURLToPath(new URL("../bin", import.meta.url)) + delimiter + process.env.PATH;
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
  pi.on("session_start", async () => {
    if (!process.connected) return;
    process.on("message", control);
    process.once("disconnect", ready.resolve);
    process.send?.("pi-child-ready", error => { if (error) ready.resolve(); });
    await ready.promise;
    process.off("disconnect", ready.resolve);
    process.channel?.unref(); // A message listener would otherwise keep the print worker alive.
  });
  pi.on("session_shutdown", () => { process.off("message", control); });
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
    process.send?.({ type: "pi-child-context", usage: ctx.getContextUsage(), ...counter.price }, () => {});
  }
  pi.on("turn_end", reportContext);
  pi.on("session_compact", reportContext);
  pi.on("agent_settled", reportContext);

  pi.on("input", async ({ source }, ctx) => {
    function reject(reason: string) {
      console.error(reason);
      // Only the initial print prompt is proof of a pre-request rejection.
      // A later extension input can be handled after a paid turn.
      if (!run && source === "interactive" && process.connected) {
        // Startup extensions can append usage before Pi creates a transcript.
        try {
          countUsage(ctx);
          const price = counter.price.cost === undefined && !counter.price.partial ? { cost: 0 } : counter.price;
          process.send?.({ type: "pi-child-rejected", tokens: counter.tokens, ...price }, () => {});
        } catch {
          // Pi continues on input handler exceptions. Never let reporting unblock the prompt.
        }
      }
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
    const provider = process.env.PI_CHILD_PROVIDER;
    if (provider && !ctx.modelRegistry.getRegisteredProviderIds().includes(provider)) {
      return reject("The child must keep the provider extension for " + provider + " enabled.");
    }
    // A different cwd may have a different catalogue. Reject fuzzy matches and clamping.
    if (!ctx.model || ctx.model.provider + "/" + ctx.model.id !== process.env.PI_CHILD_MODEL ||
        ctx.thinkingLevel !== process.env.PI_CHILD_THINKING) {
      return reject("Child could not select the exact configured model and thinking level.");
    }
    const endpoint = await endpointFingerprint(ctx, ctx.model);
    if (!endpoint || endpoint !== process.env.PI_CHILD_ENDPOINT) {
      return reject("Child provider endpoint changed or could not be verified. Check the provider configuration in both directories.");
    }
  });
}
