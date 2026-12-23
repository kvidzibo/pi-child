import { resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { getAgentDir, getPackageDir, parseArgs } from "@earendil-works/pi-coding-agent";
import type { Configured } from "./config.ts";
import { spawnTask, waitForTask } from "./process.ts";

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
  return { args, env: env as Record<string, string> };
}

// Strip legacy opt-in and parent context. Only the launch command can assign
// a new role and verification token to the worker.
export function workerEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^PI_(CHILD_ENABLED|.*_(ROLE|FINGERPRINT))$/i.test(key)) delete env[key];
  }
  return { ...env, PI_CODING_AGENT_DIR: resolve(getAgentDir()) };
}

export async function launchOptions(config: Configured, cwd: string, signal: AbortSignal, env = workerEnvironment()) {
  if (!config.launchArgsCommand) return { args: [], env: {} };
  const [file, ...args] = config.launchArgsCommand;
  signal.throwIfAborted();
  const child = spawnTask(file, args, {
    cwd,
    env: { ...env, PI_CHILD_MODEL: config.model, PI_CHILD_THINKING: config.thinking,
      PI_PACKAGE_DIR: getPackageDir() },
  });
  const failure = new AbortController();
  const timeout = setTimeout(() => failure.abort("timed out after 15 seconds"), 15_000);
  const maxBuffer = 256 * 1024;
  function capture(stream: "stdout" | "stderr") {
    const chunks: Buffer[] = [];
    let bytes = 0;
    child[stream].on("data", (chunk: Buffer) => {
      const kept = chunk.subarray(0, maxBuffer - bytes);
      if (kept.length) chunks.push(kept);
      bytes += kept.length;
      if (kept.length < chunk.length) failure.abort(stream + " maxBuffer length exceeded");
    });
    return () => Buffer.concat(chunks, bytes).toString("utf8");
  }
  const stdout = capture("stdout"), stderr = capture("stderr");
  const failed = (reason: string) => {
    const detail = stripVTControlCharacters(stderr()).trim().slice(-2048);
    return new Error("Launch command failed (" + reason + ")" + (detail ? ": " + detail : ""));
  };
  const done = waitForTask(child, AbortSignal.any([signal, failure.signal]));
  child.stdin.on("error", () => {});
  child.stdin.end();
  const { code, termination } = await done.catch((error: NodeJS.ErrnoException) => {
    signal.throwIfAborted();
    if (failure.signal.aborted) throw failed(failure.signal.reason);
    throw failed(error.code === "ENOENT" ? "executable or working directory not found" : error.code || file);
  }).finally(() => clearTimeout(timeout));
  if (code !== 0) throw failed(termination ?? "exit code " + code);
  return parsePlan(stdout());
}
