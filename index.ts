import { resolve } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { configured, defaults, loadSettings, menu, type Settings } from "./src/config.ts";
import { Manager } from "./src/manager.ts";
import { runChild } from "./src/runner.ts";
import { footer } from "./src/status.ts";

const parameters = Type.Object({
  task: Type.String({ minLength: 1, description: "Self-contained task, context, constraints and expected result." }),
  cwd: Type.Optional(Type.String({ minLength: 1, description: "Working directory, relative to the parent's cwd or absolute." })),
}, { additionalProperties: false });

export default function piChild(pi: ExtensionAPI) {
  if (Number(process.env.PI_SUBAGENT_DEPTH) >= 1) return;

  let settings: Settings = defaults;
  let manager: Manager | undefined;
  let status: ReturnType<typeof footer> | undefined;
  let userPrompt = false;
  const queuedPrompts: string[] = [];

  const tool: ToolDefinition<typeof parameters> = {
    name: "pi_child",
    label: "Pi Child",
    get description() {
      return "Delegate a self-contained task to an independent Pi worker and wait for its final response. " +
        "It can read, edit, write and run commands but cannot see this conversation. Include all necessary context. " +
        "Parallelize independent tasks only; use separate worktrees or disjoint files for implementation. " +
        `Max concurrent children: ${settings.concurrency}. Extra calls queue automatically. ` +
        `Execution timeout per child: ${settings.timeoutMinutes} min (excludes queue time). ` +
        `Max launches per user request: ${settings.launches}. Queued, failed and cancelled calls count. ` +
        "The budget does not reset between model turns.";
    },
    promptSnippet: "Delegate an independent investigation or implementation to a Pi child",
    promptGuidelines: ["Use pi_child for delegation, never shell out to another agent. Verify child results before relying on them."],
    parameters,
    async execute(_id, { task, cwd }, signal, _update, ctx) {
      if (!manager) throw new Error("Pi Child is disabled.");
      if (!task.trim()) throw new Error("Provide a non-empty task.");
      const config = settings;
      if (!configured(ctx, config)) throw new Error("Child model or thinking level unavailable. Check /pi-child.");
      const directory = resolve(ctx.cwd, cwd ?? ".");
      const { text, sessionId, sessionFile } = await manager.submit(task, signal, childSignal =>
        runChild(ctx, config, task, directory, childSignal));
      return {
        content: [{ type: "text", text: `${text}\n\nChild session ID: ${sessionId}\nSession file: ${sessionFile}` }],
        details: { model: config.model, thinking: config.thinking, cwd: directory, sessionId, sessionFile },
      };
    },
  };

  function stop() {
    manager?.stop();
    manager = undefined;
    userPrompt = false;
    queuedPrompts.length = 0;
    status?.clear();
    status = undefined;
  }

  let editing: AbortController | undefined;
  pi.on("session_shutdown", () => {
    editing?.abort();
    stop();
  });
  pi.on("input", event => {
    if (!manager) return;
    // An idle input may be intercepted or rejected. Never carry its source over to the next input.
    if (!event.streamingBehavior) userPrompt = event.source !== "extension";
    else if (event.source !== "extension") queuedPrompts.push(event.text);
  });
  pi.on("before_agent_start", event => {
    // Only a newly accepted run consumes the idle input marker. A rejected RPC
    // prompt during streaming must not give the next follow-up a new budget.
    if (event.messageType === "user" && userPrompt) manager?.newRequest();
    userPrompt = false;
  });
  pi.on("message_start", ({ message }) => {
    if (!manager || message.role !== "user" || !queuedPrompts.length) return;
    // Pi omits the source on delivery. Only credit a matching user submission:
    // an automated follow-up may have been rewritten by another extension.
    const text = typeof message.content === "string" ? message.content :
      message.content.map(part => part.type === "text" ? part.text : "").join("");
    const index = queuedPrompts.indexOf(text);
    if (index === -1) return;
    queuedPrompts.splice(index, 1);
    manager.newRequest();
  });
  pi.on("agent_settled", () => {
    queuedPrompts.length = 0;
    userPrompt = false;
  });

  pi.registerCommand("pi-child", {
    description: "Configure child workers and enable or disable them for this session",
    async handler(_args, ctx) {
      if (!ctx.hasUI) throw new Error("Use /pi-child in an interactive session.");
      if (editing) {
        ctx.ui.notify("Pi Child settings are already open.", "warning");
        return;
      }
      editing = new AbortController();
      try {
        if (!manager) settings = await loadSettings();
        await menu(ctx, settings, !!manager, (next, enable) => {
          const limitsChanged = next.concurrency !== settings.concurrency || next.launches !== settings.launches ||
            next.timeoutMinutes !== settings.timeoutMinutes;
          settings = next;
          if (!enable) {
            if (!manager) return;
            stop();
            // Pi cannot unregister a tool. Hidden also withdraws it from codemode.
            pi.registerTool({ ...tool, exposure: "hidden" });
            ctx.ui.notify("Pi Child disabled.", "info");
          } else if (!manager) {
            manager = new Manager(settings, () => status?.paint());
            if (ctx.mode === "tui") status = footer(ctx.ui, manager);
            pi.registerTool(tool);
            if (!pi.getActiveTools().includes(tool.name)) {
              stop();
              pi.registerTool({ ...tool, exposure: "hidden" });
              throw new Error("The current tool allowlist excludes pi_child.");
            }
            ctx.ui.notify("Pi Child enabled for this session.", "info");
          } else {
            manager.configure(settings);
            if (limitsChanged) pi.registerTool(tool);
          }
        }, () => manager?.tasks.map(t => t.state + "  ·  " + t.name.replace(/\s+/g, " ").slice(0, 120)) ?? [], editing.signal);
      } finally {
        editing = undefined;
      }
    },
  });
}
