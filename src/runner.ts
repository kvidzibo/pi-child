import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { getAgentDir, getPackageDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { launchPlan, role, type Events } from "./context.ts";
import type { Configured } from "./config.ts";
import { spawnTask, waitForTask } from "./process.ts";

const instructions = "You are a Pi child. Complete the assigned task autonomously, including implementation and verification. " +
  "Do not delegate or launch other agents. Report changes, verification results, and blockers concisely.";
const guard = fileURLToPath(new URL("./guard.ts", import.meta.url));
// Use the same Pi installation, without invoking a Windows npm .cmd shim via a shell.
const cli = join(getPackageDir(), "dist", "bundle", "cli.js");

export async function runChild(events: Events, ctx: ExtensionContext, config: Configured, task: string, cwd: string,
  signal: AbortSignal) {
  const parentId = ctx.sessionManager.getSessionId();
  signal.throwIfAborted();
  // A resumed session's header need not have passed Pi's CLI session ID validation.
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(parentId)) {
    throw new Error("Invalid parent session ID.");
  }
  const provider = config.model.split("/")[0];
  const requiresProvider = ctx.modelRegistry.getRegisteredProviderIds().includes(provider);
  const plan = await launchPlan(events, config.model, cwd, signal).catch(error => {
    if (ctx.hasUI && !signal.aborted) ctx.ui.notify("Pi Child: " + error.message, "error");
    throw error;
  });
  signal.throwIfAborted();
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
      PI_CHILD_PROVIDER: requiresProvider ? provider : undefined },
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
  const { code, termination } = await done;
  if (code !== 0 || !output.trim()) {
    // Pi warns on stderr when --session-id intentionally creates a fresh session.
    const warning = `Warning: No project session found with id '${sessionId}'; creating a new session with that id.`;
    const error = stripVTControlCharacters(diagnostics).replace(warning, "").trim();
    throw new Error(error || (code === 0 ? "Child returned no answer." : "Child exited with " + (termination ?? code)));
  }
  const text = output.length > outputLimit ? output.slice(0, outputLimit) + "\n[Child output truncated]" : output.trim();
  // Pi chooses the timestamp. Match our ID, never the newest sibling's transcript.
  const filename = (await readdir(sessionDir)).find(name => name.endsWith(`_${sessionId}.jsonl`));
  if (!filename) throw new Error(`Child session ${sessionId} not found in ${sessionDir}.`);
  return { text, sessionId, sessionFile: join(sessionDir, filename) };
}
