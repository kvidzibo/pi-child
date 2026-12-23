import { randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { getAgentDir, getPackageDir, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { launchPlan, role, untilAborted, type Events } from "./context.ts";
import { endpointFingerprint } from "./guard.ts";
import type { Configured } from "./config.ts";
import type { ChildControls } from "./manager.ts";
import { spawnTask, waitForTask } from "./process.ts";

const instructions = "You are a Pi child. Complete the assigned task autonomously, including implementation and verification. " +
  "Do not delegate or launch other agents. Report changes, verification results, and blockers concisely.";
const guard = fileURLToPath(new URL("./guard.ts", import.meta.url));
// Use the same Pi installation, without invoking a Windows npm .cmd shim via a shell.
const cli = join(getPackageDir(), "dist", "bundle", "cli.js");

// Match Pi's /session totals across all turns, not just the final context window.
export async function sessionTokens(path: string) {
  // A worker may already have timed out; its recorded turns are still valid.
  const stream = createReadStream(path);
  let total = 0;
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let entry: SessionEntry;
      try { entry = JSON.parse(line); }
      catch { continue; } // An interrupted final write doesn't invalidate earlier turns.
      let usage;
      if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) {
        usage = entry.message.usage;
      } else if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
        usage = entry.usage;
      }
      if (!usage) continue;
      const { input, output, cacheRead, cacheWrite } = usage;
      if (![input, output, cacheRead, cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0)) return;
      total += input + output + cacheRead + cacheWrite;
    }
    if (Number.isSafeInteger(total) && total > 0) return total;
  } catch {
    // Missing or unreadable usage must never turn a child answer into a failure.
  } finally {
    stream.destroy();
  }
}

export async function runChild(events: Events, ctx: ExtensionContext, config: Configured, task: string, cwd: string,
  signal: AbortSignal, recordTokens: (tokens: Promise<number | undefined>) => void, recordContext: (usage: unknown) => void,
  controls: ChildControls) {
  const parentId = ctx.sessionManager.getSessionId();
  signal.throwIfAborted();
  // A resumed session's header need not have passed Pi's CLI session ID validation.
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(parentId)) {
    throw new Error("Invalid parent session ID.");
  }
  const plan = await launchPlan(events, config.model, cwd, signal).catch(error => {
    if (ctx.hasUI && !signal.aborted) ctx.ui.notify("Pi Child: " + error.message, "error");
    throw error;
  });
  signal.throwIfAborted();
  const endpoint = await untilAborted(endpointFingerprint(ctx, config), signal);
  if (!endpoint) throw new Error("Could not verify the child provider endpoint. Check /pi-child.");
  const agentDir = resolve(getAgentDir());
  const sessionDir = join(agentDir, "pi-child", "sessions", parentId);
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });
  signal.throwIfAborted();
  const sessionId = randomUUID();
  const args = [
    "--print", "--session-dir", sessionDir, "--session-id", sessionId,
    "--model", config.model, "--thinking", config.thinking,
    "-e", guard,
    "--append-system-prompt", instructions,
  ];
  if (plan?.extensions) args.push("--no-extensions", ...plan.extensions.flatMap(path => ["-e", path]));
  // Do not pass the parent's role or preset verification token to a fresh worker.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^PI_(CHILD_ENABLED|.*_(ROLE|FINGERPRINT))$/i.test(key)) delete env[key];
  }
  const bundled = existsSync(cli);
  const child = spawnTask(bundled ? process.execPath : "pi", bundled ? [cli, ...args] : args, {
    cwd,
    env: { ...env, PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENT_DEPTH: "1",
      PI_CONTEXT_ROLE: plan ? role : undefined, PI_CONTEXT_FINGERPRINT: plan?.fingerprint,
      PI_CHILD_MODEL: config.model, PI_CHILD_THINKING: config.thinking,
      PI_CHILD_PROVIDER: config.requiresProvider ? config.provider : undefined, PI_CHILD_ENDPOINT: endpoint },
  });
  function sendControl() {
    if (child.connected) child.send(controls.wrapUp.aborted ? "pi-child-wrap-up" : "pi-child-run", () => {});
  }
  child.on("message", message => {
    if (message === "pi-child-ready") {
      // Sample only after the guard is listening, including requests made before spawn.
      if (!controls.wrapUp.aborted) controls.wrapUp.addEventListener("abort", sendControl, { once: true });
      sendControl();
    } else if (message && typeof message === "object" && "type" in message) {
      if (message.type === "pi-child-context") recordContext("usage" in message ? message.usage : undefined);
      if (message.type === "pi-child-tools" && "count" in message && typeof message.count === "number") {
        controls.recordToolCalls(message.count);
      }
    }
  });
  const outputLimit = 50_000;
  let output = "", diagnostics = "";
  child.stdout.setEncoding("utf8").on("data", data => {
    if (output.length <= outputLimit) output = (output + data).slice(0, outputLimit + 1);
  });
  child.stderr.setEncoding("utf8").on("data", data => {
    diagnostics = (diagnostics + data).slice(-4096);
  });
  const done = waitForTask(child, signal);
  // Never parse a task as a CLI flag, @file reference or slash command.
  child.stdin.on("error", () => {}); // Early CLI exit; report its stderr above.
  child.stdin.end("Assigned task:\n" + task);
  const outcome = await done.catch(error => ({ error }));
  controls.wrapUp.removeEventListener("abort", sendControl);
  // Match our ID even for a failed run: earlier turns may already have used tokens.
  const failed = "error" in outcome || outcome.code !== 0 || !output.trim();
  const lookup = readdir(sessionDir, { withFileTypes: true }).then(files => {
    const file = files.find(f => f.isFile() && f.name.endsWith(`_${sessionId}.jsonl`));
    return file && join(sessionDir, file.name);
  });
  recordTokens(lookup.then(path => path ? sessionTokens(path) : undefined));
  if ("error" in outcome) throw outcome.error;
  if (failed) {
    const { code, termination } = outcome;
    // Pi warns on stderr when --session-id intentionally creates a fresh session.
    const warning = `Warning: No project session found with id '${sessionId}'; creating a new session with that id.`;
    const error = stripVTControlCharacters(diagnostics).replace(warning, "").trim();
    throw new Error(error || (code === 0 ? "Child returned no answer." : "Child exited with " + (termination ?? code)));
  }
  const text = output.length > outputLimit ? output.slice(0, outputLimit) + "\n[Child output truncated]" : output.trim();
  const sessionFile = await lookup;
  if (!sessionFile) throw new Error(`Child session ${sessionId} not found in ${sessionDir}.`);
  return { text, sessionId, sessionFile };
}
