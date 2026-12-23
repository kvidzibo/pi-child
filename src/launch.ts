import { execFile } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { getAgentDir, getPackageDir, parseArgs } from "@earendil-works/pi-coding-agent";
import type { Configured } from "./config.ts";

const reserved = new Set([
  "--model", "--models", "--provider", "--thinking", "--agent-dir", "--session", "--session-id", "--session-dir",
  "--no-session", "--fork", "--continue", "-c", "--resume", "-r", "--print", "-p", "--mode", "--export",
  "--help", "-h", "--version", "-v", "--list-models", "--approve", "-a", "--",
]);

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function string(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0");
}

function parsePlan(stdout: string) {
  let plan: unknown;
  try { plan = JSON.parse(stdout); }
  catch { throw new Error("Launch command must print JSON on stdout."); }
  if (!record(plan) || !("args" in plan || "env" in plan) || Object.keys(plan).some(k => k !== "args" && k !== "env")) {
    throw new Error("Expected a launch object with args and/or env.");
  }
  const { args = [], env = {} } = plan;
  if (!Array.isArray(args) || !args.every(string) || args.some(a => reserved.has(a.split("=", 1)[0]))) {
    throw new Error("Invalid or reserved launch arguments.");
  }
  // Pi consumes the following argument for flags such as -e. Check for a
  // dangling flag as well as prompts and @file inputs, without parsing shell text.
  const parsed = parseArgs([...args, "--print"]);
  if (!parsed.print || parsed.diagnostics.length || parsed.messages.length || parsed.fileArgs.length) {
    throw new Error("Launch arguments must be complete Pi options, not prompts or files.");
  }
  if (!record(env) || Object.entries(env).some(([key, value]) => !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) ||
    /^(PI_CHILD_|PI_SUBAGENT_DEPTH$|PI_CODING_AGENT_DIR$|PI_PACKAGE_DIR$)/i.test(key) || !string(value))) {
    throw new Error("Invalid or reserved launch environment.");
  }
  return { args, env: env as Record<string, string>, filtered: !!parsed.noExtensions };
}

// Role assignments and their verification tokens belong to one launch.
// Only the new command's output can supply them to the next worker.
export function workerEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^PI_.*_(ROLE|FINGERPRINT)$/i.test(key)) delete env[key];
  }
  return env;
}

export async function launchOptions(config: Configured, cwd: string, signal?: AbortSignal) {
  if (!config.launchArgsCommand) return { args: [], env: {}, filtered: false };
  const [file, ...args] = config.launchArgsCommand;
  signal?.throwIfAborted();
  const output = await new Promise<string>((resolve, reject) => {
    const command = execFile(file, args, {
      cwd, signal, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 256 * 1024,
      env: { ...workerEnvironment(), PI_CHILD_MODEL: config.model, PI_CHILD_THINKING: config.thinking,
        PI_CODING_AGENT_DIR: getAgentDir(), PI_PACKAGE_DIR: getPackageDir() },
    }, (error, stdout, stderr) => {
      if (signal?.aborted) return reject(signal.reason);
      if (!error) return resolve(stdout);
      const detail = stripVTControlCharacters(stderr).trim().slice(-2048);
      let reason = error.code || error.signal || file;
      if (error.killed && error.signal === "SIGKILL") reason = "timed out after 15 seconds";
      else if (error.code === "ENOENT") reason = "executable or working directory not found";
      else if (typeof error.code === "number") reason = "exit code " + error.code;
      reject(new Error("Launch command failed (" + reason + ")" + (detail ? ": " + detail : "")));
    });
    command.stdin?.end();
  });
  return parsePlan(output);
}
