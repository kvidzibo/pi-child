import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { getAgentDir, getPackageDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { launchOptions, workerEnvironment } from "./launch.ts";
import type { Configured } from "./config.ts";

const instructions = "You are a Pi child. Complete the assigned task autonomously, including implementation and verification. " +
  "Do not delegate or launch other agents. Report changes, verification results, and blockers concisely.";
const guard = fileURLToPath(new URL("./guard.ts", import.meta.url));
// Use the same Pi installation, without invoking a Windows npm .cmd shim via a shell.
const cli = join(getPackageDir(), "dist", "bundle", "cli.js");

export async function runChild(ctx: ExtensionContext, config: Configured, task: string, cwd: string, signal: AbortSignal) {
  const parentId = ctx.sessionManager.getSessionId();
  signal.throwIfAborted();
  // A resumed session's header need not have passed Pi's CLI session ID validation.
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(parentId)) {
    throw new Error("Invalid parent session ID.");
  }
  const plan = await launchOptions(config, cwd, signal).catch(error => {
    if (ctx.hasUI && !signal.aborted) ctx.ui.notify("Pi Child: " + error.message, "error");
    throw error;
  });
  signal.throwIfAborted();
  const provider = config.model.split("/")[0];
  const requiresProvider = plan.filtered && ctx.modelRegistry.getRegisteredProviderIds().includes(provider);
  const sessionDir = resolve(getAgentDir(), "pi-child", "sessions", parentId);
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });
  signal.throwIfAborted();
  const sessionId = randomUUID();
  const text = await new Promise<string>((resolve, reject) => {
    const args = [
      "--print", "--session-dir", sessionDir, "--session-id", sessionId,
      "--model", config.model, "--thinking", config.thinking,
      "-e", guard,
      "--append-system-prompt", instructions,
      ...plan.args,
    ];
    const bundled = existsSync(cli);
    const child = spawn(bundled ? process.execPath : "pi", bundled ? [cli, ...args] : args, {
      cwd,
      env: { ...workerEnvironment(), ...plan.env, PI_SUBAGENT_DEPTH: "1", PI_CHILD_MODEL: config.model, PI_CHILD_THINKING: config.thinking,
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
    // Keep the concurrency slot until Pi has stopped its own shell processes.
    let force: NodeJS.Timeout | undefined;
    function stop() {
      child.kill("SIGTERM");
      force = setTimeout(() => child.kill("SIGKILL"), 3000);
    }
    signal.addEventListener("abort", stop, { once: true });
    child.on("error", reject);
    child.on("close", (code, termination) => {
      clearTimeout(force);
      signal.removeEventListener("abort", stop);
      if (signal.aborted) return reject(signal.reason);
      if (code !== 0 || !output.trim()) {
        // Pi warns on stderr when --session-id intentionally creates a fresh session.
        const warning = `Warning: No project session found with id '${sessionId}'; creating a new session with that id.`;
        const error = stripVTControlCharacters(diagnostics).replace(warning, "").trim();
        return reject(new Error(error || (code === 0 ? "Child returned no answer." :
          "Child exited with " + (termination ?? code))));
      }
      resolve(output.length > outputLimit ? output.slice(0, outputLimit) + "\n[Child output truncated]" : output.trim());
    });
    // Never parse a task as a CLI flag, @file reference or slash command.
    child.stdin.on("error", () => {}); // Early CLI exit; report its stderr above.
    child.stdin.end("Assigned task:\n" + task);
  });
  // Pi chooses the timestamp. Match our ID, never the newest sibling's transcript.
  const filename = (await readdir(sessionDir)).find(name => name.endsWith(`_${sessionId}.jsonl`));
  if (!filename) throw new Error(`Child session ${sessionId} not found in ${sessionDir}.`);
  return { text, sessionId, sessionFile: join(sessionDir, filename) };
}
