// Child-quality eval: does a child finish its task, or give up early? See README.md.
// A Pi extension, so children start through the real runner and preset. No parent model turn.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { configured } from "../src/config.ts";
import { Manager } from "../src/manager.ts";
import { defaultStalls } from "../src/stall-settings.ts";
import { childCases, type ChildCase } from "./child-cases.ts";

// ref: another commit to take the extension from, to compare versions.
interface Variant { model: string; thinking: string; ref?: string }
interface Plan { ref: string; reps: number; cap: number; cases: string[]; variants: Record<string, Variant> }
interface Result {
  case: string; variant: string; rep: number; seconds: number; cost: number; calls: number;
  partial?: boolean; answer?: string; error?: string; sessionFile?: string;
}

const repo = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(path, "utf8");

function unpack(from: string, ref: string, dir: string) {
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-xf", "-"], { cwd: dir, input: execFileSync("git", ["archive", ref], { cwd: from, maxBuffer: 1e9 }) });
}

// Rebuild a folder unless it was finished, so a failed or interrupted setup is never evaluated.
function build(dir: string, make: () => void) {
  const ready = dir + ".ready";
  if (existsSync(dir) && existsSync(ready)) return;
  for (const path of [ready, dir]) rmSync(path, { recursive: true, force: true });
  make();
  writeFileSync(ready, "");
}

function prepare(name: string, c: ChildCase, work: string) {
  if (c.folder) {
    cpSync(c.folder, work, { recursive: true, verbatimSymlinks: true });
    // Links aren't files here, so scripts shared with the original stay unchanged.
    for (const file of readdirSync(work, { recursive: true, withFileTypes: true })) {
      if (!file.isFile() || !/\.(mjs|sh)$/.test(file.name) || /[/\\]node_modules([/\\]|$)/.test(file.parentPath.slice(work.length))) continue;
      const path = join(file.parentPath, file.name), text = read(path);
      if (text.includes("{work}")) writeFileSync(path, text.replaceAll("{work}", () => work));
    }
    return;
  }
  if (!c.ref) throw new Error(`${name}: needs a ref or a folder.`);
  const from = c.repo ?? repo;
  if (c.history) {
    // One clone for each case, with a worktree and branch for each run.
    const clone = join(work, "../../clones", name);
    build(clone, () => execFileSync("git", ["clone", "-q", "--no-local", "--no-checkout", from, clone]));
    execFileSync("git", ["fetch", "-q", "origin"], { cwd: clone }); // The commit may be newer than the clone.
    execFileSync("git", ["worktree", "prune"], { cwd: clone });
    execFileSync("git", ["worktree", "add", "-q", "-B", "trial-" + basename(work), work, c.ref], { cwd: clone });
    return;
  }
  unpack(from, c.ref, work);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: work });
  git("init", "-q", "-b", "trial");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Initial snapshot");
  c.change?.(work);
}

// The opening says the task wasn't done. A gap mentioned later isn't giving up.
const quit = /\b(?:can(?:not|.t)|(?:could|did)(?: not|n.t))\b[^.]{0,40}\b(?:complete|provide|give|finish|answer)|not completed|in this pass/i;
// Answered what it could and said so.
const partial = /\bpartial\W+(?:answer|comparison|findings|inventory|report|review|table)|\b(?:is|are|was|remains?) incomplete\b/i;
// Counts toward the cap for a run whose bill is unknown or only a subtotal.
const unknownCost = 0.25;

function summarize(results: Result[], names: string[], cases: Record<string, ChildCase>) {
  const lines = ["variant | runs | errors | quit | partial | parts | seconds | calls | cost", "---|---|---|---|---|---|---|---|---"];
  for (const name of names) {
    const rows = results.filter(r => r.variant === name);
    const mean = (of: (r: Result) => number) => rows.reduce((sum, r) => sum + of(r), 0) / rows.length;
    const openings = rows.map(r => (r.answer ?? "").slice(0, 350));
    if (rows.length) lines.push([name, rows.length, rows.filter(r => r.error).length,
      openings.filter(text => quit.test(text)).length,
      openings.filter(text => !quit.test(text) && partial.test(text)).length,
      (100 * mean(r => score(r, cases))).toFixed(0) + "%",
      mean(r => r.seconds).toFixed(0), mean(r => r.calls).toFixed(1), "$" + mean(r => r.cost).toFixed(4)].join(" | "));
  }
  return lines.join("\n");
}

function score(r: Result, cases: Record<string, ChildCase>) {
  const parts = cases[r.case].parts;
  return parts.filter(part => new RegExp(part, "is").test(r.answer ?? "")).length / parts.length;
}

async function live(pi: ExtensionAPI, ctx: ExtensionCommandContext, out: string) {
  const plan: Plan = JSON.parse(read(join(out, "plan.json")));
  if (!(Number.isFinite(plan.cap) && plan.cap > 0)) throw new Error("plan.json needs a cap in USD, as a number.");
  const local = join(import.meta.dirname, "cases.local.json");
  const cases: Record<string, ChildCase> = { ...childCases, ...(existsSync(local) && JSON.parse(read(local))) };
  // Names become folders that are deleted and rebuilt.
  for (const name of plan.cases) {
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]*$/i.test(name) || !Object.hasOwn(cases, name)) throw new Error("Unknown or invalid case: " + name);
  }
  if (new Set(plan.cases).size !== plan.cases.length) throw new Error("plan.json lists a case twice.");
  const names = Object.keys(plan.variants);
  for (const name of names) if (!/^[a-z0-9][a-z0-9-]*$/i.test(name)) throw new Error("Invalid variant name: " + name);
  const runners = new Map<string, typeof import("../src/runner.ts")>();
  for (const name of names) {
    const ref = plan.variants[name].ref ?? plan.ref;
    if (!/^[0-9a-f]{40}$/.test(ref)) throw new Error("plan.json needs full commit IDs.");
    const dir = join(out, "extension-" + ref);
    build(dir, () => {
      unpack(repo, ref, dir);
      symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
    });
    runners.set(name, await import(join(dir, "src/runner.ts")));
  }
  mkdirSync(join(out, "results"), { recursive: true });
  const results: Result[] = [];
  let spent = 0;
  const add = (result: Result) => {
    spent += result.cost + (result.partial ? unknownCost : 0);
    results.push(result);
  };
  const manager = new Manager<Awaited<ReturnType<typeof import("../src/runner.ts").runChild>>>(
    { concurrency: 3, launches: Number.MAX_SAFE_INTEGER, timeoutMinutes: 10, stalls: defaultStalls }, () => {});

  // Names can't contain dots, so two jobs never share an ID.
  const jobId = (...job: [name: string, variant: string, rep: number]) => job.join(".");
  const savedPath = (...job: Parameters<typeof jobId>) => join(out, "results", jobId(...job) + ".json");

  async function run(name: string, variant: string, rep: number) {
    if (spent >= plan.cap) return;
    const id = jobId(name, variant, rep);
    const c = cases[name], work = join(out, "work", id);
    build(work, () => prepare(name, c, work));
    const result: Result = { case: name, variant, rep, seconds: 0, cost: 0, calls: 0, partial: true };
    const save = () => {
      const path = savedPath(name, variant, rep);
      writeFileSync(path + ".tmp", JSON.stringify(result, null, 2));
      renameSync(path + ".tmp", path);
    };
    // If the eval is interrupted, this run may still have cost something. Keep it as an error with an unknown bill.
    result.error = "Interrupted";
    save();
    delete result.error;
    const done = Promise.withResolvers<void>();
    manager.submit(id, new AbortController().signal, async (signal, recordUsage, recordContext, monitor, controls) => {
      const start = performance.now();
      const usage: Promise<unknown>[] = [];
      try {
        const child = await runners.get(variant)!.runChild(pi.events, ctx, configs.get(variant)!,
          c.prompt.replaceAll("{work}", () => work), work, signal, (pending, stop) => {
            recordUsage(pending, stop);
            usage.push(pending.then(u => { result.cost = u.cost ?? 0; result.partial = u.cost === undefined || !!u.partial; }));
          }, recordContext, monitor, controls);
        result.answer = child.text;
        result.sessionFile = child.sessionFile;
        result.calls = read(child.sessionFile).split("\n").filter(Boolean).map(line => JSON.parse(line))
          .filter(e => e.message?.role === "assistant").flatMap(e => e.message.content).filter(b => b.type === "toolCall").length;
        return child;
      } catch (error) {
        result.error = String(error);
        throw error;
      } finally {
        result.seconds = (performance.now() - start) / 1000;
        void Promise.allSettled(usage).then(() => done.resolve());
      }
    });
    await done.promise;
    save();
    console.error(id, result.error ?? "done", result.seconds.toFixed(0) + "s", "$" + result.cost.toFixed(4));
    add(result);
  }

  // Rotate variants, so none always runs first or beside the same neighbour.
  const jobs = Array.from({ length: plan.reps }, (_, rep) => plan.cases.flatMap((name, i) =>
    names.map((_, j) => [name, names[(i + j + rep) % names.length], rep] as const))).flat();
  // Count every saved bill before starting anything new.
  const pending = jobs.filter(job => {
    const path = savedPath(...job);
    if (!existsSync(path)) return true;
    add(JSON.parse(read(path)));
    return false;
  });
  // Check every model still needed before the first paid run. Finished variants can be scored without theirs.
  const configs = new Map([...new Set(pending.map(([, variant]) => variant))].map(name => {
    const { model, thinking } = plan.variants[name];
    const config = configured(ctx, { model, thinking, contextPreset: "Light Worker" });
    if (!config) throw new Error(`${name}: ${model} ${thinking} is unavailable.`);
    return [name, config];
  }));
  const loops = await Promise.allSettled(Array.from({ length: 3 }, async () => {
    try {
      for (let job = pending.shift(); job; job = pending.shift()) await run(...job);
    } catch (error) {
      pending.length = 0; // A setup failure stops the other loops after their current run.
      throw error;
    }
  }));
  for (const loop of loops) if (loop.status === "rejected") throw loop.reason;
  const known = results.reduce((sum, r) => sum + r.cost, 0), unknown = results.filter(r => r.partial).length;
  const summary = summarize(results, names, cases) + `\n\n${results.length} runs, $${known.toFixed(2)}` +
    (unknown ? ` plus an unknown amount in ${unknown} runs` : "");
  writeFileSync(join(out, "summary.md"), summary + "\n");
  console.error(summary);
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("child-eval", {
    description: "Run or rescore the child-quality eval in a folder with plan.json",
    handler: (args, ctx) => live(pi, ctx, resolve(args.trim())),
  });
}
