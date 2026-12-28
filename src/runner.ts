import { randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { getAgentDir, getPackageDir, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { launchPlan, untilAborted, type Events } from "./context.ts";
import { captureMargin, endpointFingerprint, startupAckTimeoutExit } from "./guard.ts";
import type { Configured } from "./config.ts";
import type { ChildControls, RecordUsage } from "./manager.ts";
import { addPrice, UsageCounter, validCost, type ChildUsage, type Price } from "./usage.ts";
import { answerFd, spawnTask, waitForTask } from "./process.ts";
import type { StallMonitor } from "./stalls.ts";

// Light often slightly overshoots the length parents request, so cut later than that.
export const lightRequestLimit = 3_000;
const lightOutputLimit = 5_000;

function instructions({ commandTimeout, tier }: ChildControls, ruleIds: string[] = []) {
  const timeout = `Shell timeouts are in seconds (${commandTimeout ? `default ${commandTimeout}` : "no default"}).`;
  if (tier === "light") {
    // Match enabled, visible rule IDs, never a preset name (local copies can be edited).
    const rules = [
      ["worker/implementation-only", "Never delegate."],
      ["worker/report-results/light", "Only run assigned checks or gather facts. Don't edit source or fix failures. " +
        "Report blockers and, for checks, commands and exit status."],
    ];
    const budget = "Give concise findings with file:line references or exact errors. " +
      `Aim for ≤1600 characters; answers are truncated after ${lightOutputLimit}.`;
    const prompt = [timeout, budget], fallback: string[] = [];
    for (const [id, text] of rules) (ruleIds.includes(id) ? fallback : prompt).push(text);
    return { prompt: prompt.join(" "), fallback: fallback.join(" ") || undefined };
  }
  return { prompt: "Never delegate. Complete and verify the task. Report changed files, checks, results and blockers briefly. " +
    timeout + " On timeout check partial results; narrow the command or justify a longer timeout." };
}

const guard = fileURLToPath(new URL("./guard.ts", import.meta.url));
// Use the same Pi installation, without invoking a Windows npm .cmd shim via a shell.
const cli = join(getPackageDir(), "dist", "bundle", "cli.js");

// Match Pi's /session totals across all turns, not just the final context window.
export async function sessionUsage(path: string, signal?: AbortSignal): Promise<ChildUsage> {
  // A worker may already have timed out; its recorded turns are still valid.
  const stream = createReadStream(path, { signal });
  const counter = new UsageCounter();
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let entry: SessionEntry;
      try { entry = JSON.parse(line); }
      catch {
        // An interrupted write doesn't invalidate earlier turns.
        counter.price.partial = true;
        continue;
      }
      counter.add(entry);
    }
  } catch {
    // Missing or unreadable usage must never turn a child answer into a failure.
    counter.price.partial = true;
  } finally {
    stream.destroy();
  }
  const { tokens, price, workTokens } = counter;
  return { ...price, ...(Number.isSafeInteger(workTokens) && { workTokens }),
    tokens: Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined };
}

function combined(attempts: ChildUsage[]): ChildUsage {
  // Preflight failure or cancellation before spawn cannot incur model spend.
  if (!attempts.length) return { cost: 0, workTokens: 0 };
  const price: Price = {};
  let tokens = 0;
  let workTokens: number | undefined;
  for (const attempt of attempts) {
    addPrice(price, attempt);
    tokens += attempt.tokens ?? 0;
    if (attempt.workTokens !== undefined) workTokens = (workTokens ?? 0) + attempt.workTokens;
  }
  return { ...price, ...(workTokens !== undefined && { workTokens }), tokens: tokens || undefined };
}

export async function runChild(events: Events, ctx: ExtensionContext, config: Configured, task: string, cwd: string,
  signal: AbortSignal, recordUsage: RecordUsage,
  recordContext: (usage: unknown, totals: ChildUsage) => void,
  monitor: StallMonitor | undefined, controls: ChildControls) {
  async function prepare(startup: AbortSignal) {
    const parentId = ctx.sessionManager.getSessionId();
    // A resumed session's header need not have passed Pi's CLI session ID validation.
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(parentId)) {
      throw new Error("Invalid parent session ID.");
    }
    const agentDir = resolve(getAgentDir());
    const sessionDir = join(agentDir, "pi-child", "sessions", parentId);
    const plan = await launchPlan(events, config.model, cwd, startup, config.contextPreset).catch(error => {
      if (ctx.hasUI && !startup.aborted) ctx.ui.notify("Pi Child: " + error.message, "error");
      throw error;
    });
    startup.throwIfAborted();
    const endpoint = await untilAborted(endpointFingerprint(ctx, config), startup);
    if (!endpoint) throw new Error("Could not verify the child provider endpoint. Check /pi-child.");
    await untilAborted(mkdir(sessionDir, { recursive: true, mode: 0o700 }), startup);
    return { plan, endpoint, agentDir, sessionDir };
  }

  // Both attempts share one slot, launch budget, verified route and deadline.
  // Start the replacement only after the first process has been torn down.
  let prepared: Awaited<ReturnType<typeof prepare>> | undefined;
  const attempts: ChildUsage[] = [];
  const scans: Promise<void>[] = [];
  const accounting = new AbortController();
  const retryAttempt = new Error("Retry child.");
  async function attempt(retry: boolean) {
    const controller = new AbortController();
    const attemptSignal = AbortSignal.any([signal, controller.signal]);
    attemptSignal.throwIfAborted();
    // Preflight has no worker. After spawn require positive evidence of the
    // guard's tool gate; a silent or missing extension is not proof of safety.
    let startupSafe = true;
    function expire(safe: boolean, reason: string) {
      const replay = !retry && monitor?.settings.retry && !monitor.toolStarted && safe;
      if (replay) monitor.begin(true); // Drop stale notices during SIGTERM cleanup.
      else monitor?.stop();
      controller.abort(replay ? retryAttempt : new Error(reason));
    }
    monitor?.begin(retry, () => expire(startupSafe,
      `Child startup${retry ? " on retry" : ""} timed out after ${monitor.settings.startupTimeout}s before the first turn.` +
      (!startupSafe && monitor.settings.retry && !retry ? " Could not confirm safe replay." : "")));
    const { plan, endpoint, agentDir, sessionDir } = prepared ??= await prepare(attemptSignal);
    attemptSignal.throwIfAborted();
    const sessionId = randomUUID();
    const { prompt, fallback } = instructions(controls, plan?.ruleIds);
    const args = [
      "--print", "--session-dir", sessionDir, "--session-id", sessionId,
      "--model", config.model, "--thinking", config.thinking,
      "-e", guard,
      "--append-system-prompt", prompt,
    ];
    if (controls.tier === "light") args.push("--tools", "read,bash");
    if (plan?.extensions) args.push("--no-extensions", ...plan.extensions.flatMap(path => ["-e", path]));
    // Do not pass the parent's role or preset verification token to a fresh worker.
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^PI_(CHILD_ENABLED|CONTEXT_PRESET|.*_(ROLE|FINGERPRINT))$/i.test(key)) delete env[key];
    }
    // Claude Code defaults to a 1-hour cache, which costs more to write. Children never pause long enough to need it.
    if (process.env.CLAUDE_CODE_PROMPT_CACHE_TTL === undefined) env.CLAUDE_CODE_PROMPT_CACHE_TTL = "5m"; // Any casing on Windows.
    const outputLimit = controls.tier === "light" ? lightOutputLimit : 50_000;
    const captureLimit = outputLimit + captureMargin;
    const bundled = existsSync(cli);
    startupSafe = false;
    const child = await spawnTask(bundled ? process.execPath : "pi", bundled ? [cli, ...args] : args, {
      cwd,
      env: { ...env, PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENT_DEPTH: "1",
        PI_CONTEXT_PRESET: plan?.preset, PI_CONTEXT_FINGERPRINT: plan?.fingerprint,
        PI_CHILD_DEADLINE_MS: String(controls.deadline), PI_CHILD_CAPTURE_LIMIT: String(captureLimit),
        PI_CHILD_REWRITE_TARGET: String(controls.tier === "light" ? lightRequestLimit : 37_500),
        PI_CHILD_COMMAND_TIMEOUT: String(controls.commandTimeout), PI_CHILD_LIGHT_FALLBACK: fallback,
        PI_CHILD_MONITOR: monitor ? "1" : undefined,
        PI_CHILD_RETRY_MS: monitor?.settings.retry ? String(monitor.settings.modelRetry * 1000) : undefined,
        PI_CHILD_MODEL: config.model, PI_CHILD_THINKING: config.thinking,
        PI_CHILD_PROVIDER: config.requiresProvider ? config.provider : undefined, PI_CHILD_ENDPOINT: endpoint },
    });
    const live: ChildUsage = {};
    let rejectedBeforeStart = false;
    attempts.push(live);
    function sendControl() {
      if (child.connected) child.send(controls.wrapUp.aborted ? "pi-child-wrap-up" : "pi-child-run", () => {});
    }
    child.on("message", message => {
      if (attemptSignal.aborted) return;
      if (message === "pi-child-guarded") {
        startupSafe = true;
        return;
      }
      if (message === "pi-child-ready") {
        // Sample after the guard is listening. A retry inherits a pending request.
        if (!controls.wrapUp.aborted) controls.wrapUp.addEventListener("abort", sendControl, { once: true });
        sendControl();
        return;
      }
      if (!message || typeof message !== "object" || !("type" in message)) return;
      if (message.type === "pi-child-activity" && "event" in message) {
        const event = message.event;
        if (!event || typeof event !== "object" || !("type" in event)) return;
        if (event.type === "tool" && "id" in event && typeof event.id === "string") controls.toolStarted();
        if (!monitor) return;
        if (event.type === "expired" && monitor.settings.retry && !monitor.toolStarted) {
          // The worker has fenced late calls and authorized a model retry.
          expire(true, "Model retry also timed out before tool execution.");
          return;
        }
        const started = monitor.event(event);
        if (started && monitor.settings.retry && child.connected) {
          startupSafe = false;
          child.send("pi-child-started", error => {
            // Release a waiting gate as blocked without losing a no-tool answer.
            if (error && child.connected) child.disconnect();
          });
        }
      } else if (message.type === "pi-child-context" || message.type === "pi-child-rejected") {
        // A dispatch rejection ends the turn with a synthetic empty usage
        // entry. It must not downgrade the guard's definitive startup bill.
        if (rejectedBeforeStart) return;
        if ("cost" in message && validCost(message.cost)) live.cost = Math.max(live.cost ?? 0, message.cost);
        if ("partial" in message && message.partial === true) live.partial = true;
        if ("workTokens" in message && typeof message.workTokens === "number" &&
            Number.isSafeInteger(message.workTokens) && message.workTokens >= 0) live.workTokens = message.workTokens;
        if (message.type === "pi-child-rejected") {
          rejectedBeforeStart = true;
          monitor?.stop(); // Don't replay a rejected prompt during slow worker shutdown.
          if ("tokens" in message && typeof message.tokens === "number" && Number.isSafeInteger(message.tokens) &&
              message.tokens > 0) live.tokens = message.tokens;
          return;
        }
        recordContext("usage" in message ? message.usage : undefined, combined(attempts));
      }
    });
    let output = "", diagnostics = "";
    child.stdout.resume(); // Includes unframed output from extensions and helpers.
    const answer = child.stdio[answerFd] as Readable;
    answer.setEncoding("utf8").on("data", data => {
      if (output.length < captureLimit) output = (output + data).slice(0, captureLimit);
    });
    child.stderr.setEncoding("utf8").on("data", data => {
      diagnostics = (diagnostics + data).slice(-4096);
    });
    const done = waitForTask(child, attemptSignal);
    // Never parse a task as a CLI flag, @file reference or slash command.
    child.stdin.on("error", () => {}); // Early CLI exit; report its stderr above.
    child.stdin.end("Assigned task:\n" + task);
    const outcome = await done.catch(error => ({ error }));
    controls.wrapUp.removeEventListener("abort", sendControl);
    // Pi warns on stderr when --session-id intentionally creates a fresh session.
    const warning = `Warning: No project session found with id '${sessionId}'; creating a new session with that id.`;
    const error = stripVTControlCharacters(diagnostics).replace(warning, "").trim();
    // The guard supplies final startup usage. There is no turn to scan or retry,
    // and startup output from an extension isn't an answer to a rejected prompt.
    if (rejectedBeforeStart) {
      if ("error" in outcome) throw outcome.error;
      throw new Error(error || "Child rejected the prompt before startup.");
    }
    // Match our ID even for a failed run: earlier turns may already have used tokens.
    const lookup = readdir(sessionDir, { withFileTypes: true }).then(files => {
      const file = files.find(f => f.isFile() && f.name.endsWith(`_${sessionId}.jsonl`));
      return file && join(sessionDir, file.name);
    });
    // Each scan replaces that attempt's cumulative IPC reading, never adds to it.
    scans.push(lookup.then(async path => {
      accounting.signal.throwIfAborted();
      const saved = path && await sessionUsage(path, accounting.signal);
      if (saved) {
        live.tokens = saved.tokens;
        if (saved.workTokens !== undefined) live.workTokens = Math.max(live.workTokens ?? 0, saved.workTokens);
      }
      if (saved && saved.cost !== undefined && saved.cost >= (live.cost ?? 0)) {
        live.cost = saved.cost;
        live.partial = saved.partial;
      } else live.partial = true;
    }).catch(() => { live.partial = true; }));
    if ("error" in outcome) throw outcome.error;
    if (outcome.code !== 0 || !output.trim()) {
      const { code, termination } = outcome;
      // A worker can hit its gate deadline before our startup watchdog if
      // every activity report was lost. Preserve the single safe retry only
      // when we saw the closed gate and never sent permission to open it.
      if (code === startupAckTimeoutExit && startupSafe && !retry && monitor?.settings.retry && !monitor.toolStarted) {
        throw retryAttempt;
      }
      throw new Error(error || (code === 0 ? "Child returned no answer." : "Child exited with " + (termination ?? code)));
    }
    // The answer needs a session reference, but accounting can outlive execution.
    const sessionFile = await untilAborted(lookup, signal);
    if (!sessionFile) throw new Error(error || `Child session ${sessionId} not found in ${sessionDir}.`);
    const truncated = output.length === captureLimit || output.trimEnd().length > outputLimit;
    const text = truncated
      ? output.slice(0, outputLimit).replace(/[\uD800-\uDBFF]$/, "") + "\n[Child output truncated] Transcript: " + sessionFile
      : output.trim();
    return { text, sessionId, sessionFile };
  }

  try {
    try {
      return await attempt(false);
    } catch (error) {
      if (error !== retryAttempt) throw error;
      signal.throwIfAborted();
      return await attempt(true);
    }
  } finally {
    recordUsage(Promise.all(scans).then(() => combined(attempts)), () => {
      accounting.abort();
      return combined(attempts);
    });
  }
}
