import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Explicitly loaded only in the worker, even when the parent used -e.
export default function guard(pi: ExtensionAPI) {
  if (!process.env.PI_SUBAGENT_DEPTH) return;
  process.env.PATH = fileURLToPath(new URL("../bin", import.meta.url)) + delimiter + process.env.PATH;
  pi.on("input", (_, ctx) => {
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
  });
}
