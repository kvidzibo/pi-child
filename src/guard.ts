import { hash } from "node:crypto";
import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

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

// Explicitly loaded only in the worker, even when the parent used -e.
export default function guard(pi: ExtensionAPI) {
  if (!process.env.PI_SUBAGENT_DEPTH) return;
  process.env.PATH = fileURLToPath(new URL("../bin", import.meta.url)) + delimiter + process.env.PATH;
  const wrapUp = { customType: "pi-child-wrap-up", display: false,
    content: "Wrap up now. Do not start any new work or call more tools. Report progress, results and blockers immediately." };
  let requested = false;
  let run: ExtensionContext | undefined;
  const ready = Promise.withResolvers<void>();
  function control(message: unknown) {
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
  pi.on("before_agent_start", (_, ctx) => {
    if (run) return;
    run = ctx;
    if (requested) return { message: wrapUp };
  });

  let toolCalls = 0;
  // Count validated calls before execution, so a long-running tool is visible immediately.
  pi.on("tool_call", () => {
    if (!process.connected) return;
    process.send?.({ type: "pi-child-tools", count: ++toolCalls }, () => {});
  });

  // Use the worker's effective window and Pi's estimate, including trailing tool
  // results. A null estimate after compaction clears the pre-compaction reading.
  function reportContext(_event: unknown, ctx: ExtensionContext) {
    if (!process.connected) return;
    process.send?.({ type: "pi-child-context", usage: ctx.getContextUsage() }, () => {});
  }
  pi.on("turn_end", reportContext);
  pi.on("session_compact", reportContext);
  pi.on("agent_settled", reportContext);

  pi.on("input", async (_, ctx) => {
    const expected = process.env.PI_CONTEXT_FINGERPRINT;
    if (expected) {
      let active: string | undefined;
      pi.events.emit("pi-context:active-v1", { reply(id: string) { active = id; } });
      if (active !== expected) {
        console.error("Child preset changed or Pi Context did not load. Check /pi-child and retry.");
        return { action: "handled" };
      }
    }
    const provider = process.env.PI_CHILD_PROVIDER;
    if (provider && !ctx.modelRegistry.getRegisteredProviderIds().includes(provider)) {
      console.error("The child must keep the provider extension for " + provider + " enabled.");
      return { action: "handled" };
    }
    // A different cwd may have a different catalogue. Reject fuzzy matches and clamping.
    if (!ctx.model || ctx.model.provider + "/" + ctx.model.id !== process.env.PI_CHILD_MODEL ||
        ctx.thinkingLevel !== process.env.PI_CHILD_THINKING) {
      console.error("Child could not select the exact configured model and thinking level.");
      return { action: "handled" };
    }
    const endpoint = await endpointFingerprint(ctx, ctx.model);
    if (!endpoint || endpoint !== process.env.PI_CHILD_ENDPOINT) {
      console.error("Child provider endpoint changed or could not be verified. Check the provider configuration in both directories.");
      return { action: "handled" };
    }
  });
}
