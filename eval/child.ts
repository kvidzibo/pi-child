// Child-quality eval: does a child finish its task, or give up early? See README.md.
// A Pi extension, so children start through the real runner and preset. No parent model turn.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { configured } from "../src/config.ts";
import { Manager } from "../src/manager.ts";
import { defaultStalls } from "../src/stall-settings.ts";
import { childCases, type ChildCase } from "./child-cases.ts";

const luna = "openai-codex/gpt-6-luna", terra = "openai-codex/gpt-6.1-terra";
const variants = {
  "luna-low": { model: luna, thinking: "low", side: "old" },
  "luna-low-new": { model: luna, thinking: "low", side: "new" },
  "luna-medium": { model: luna, thinking: "medium", side: "old" },
  "terra-low": { model: terra, thinking: "low", side: "old" },
} as const;
type Variant = keyof typeof variants;
interface Plan { old: string; new: string; reps: number; cap: number; cases: string[] }
interface Result {
  case: string; variant: Variant; rep: number; seconds: number; cost: number; calls: number;
  partial?: boolean; answer?: string; error?: string; sessionFile?: string;
}

const repo = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(path, "utf8");

function unpack(from: string, ref: string, dir: string) {
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-xf", "-"], { cwd: dir, input: execFileSync("git", ["archive", ref], { cwd: from, maxBuffer: 1e9 }) });
}

function prepare(c: ChildCase, work: string) {
  const from = c.repo ?? repo;
  if (c.history) {
    // One clone for all runs, with a worktree and branch for each.
    const clone = join(work, "../../clones", basename(from));
    if (!existsSync(clone)) execFileSync("git", ["clone", "-q", "--no-local", "--no-checkout", from, clone]);
    execFileSync("git", ["worktree", "add", "-q", "-b", "trial-" + basename(work), work, c.ref], { cwd: clone });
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
const partial = /\bpartial\b|\bincomplete\b/i;

function summarize(results: Result[], cases: Record<string, ChildCase>) {
  const lines = ["variant | runs | errors | quit | partial | parts | seconds | calls | cost", "---|---|---|---|---|---|---|---|---"];
  for (const name of Object.keys(variants)) {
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
  const local = join(import.meta.dirname, "cases.local.json");
  const cases: Record<string, ChildCase> = { ...childCases, ...(existsSync(local) && JSON.parse(read(local))) };
  const runners = {} as Record<"old" | "new", typeof import("../src/runner.ts")>;
  for (const side of ["old", "new"] as const) {
    const dir = join(out, "extension-" + side);
    if (!existsSync(dir)) {
      unpack(repo, plan[side], dir);
      symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
    }
    runners[side] = await import(join(dir, "src/runner.ts"));
  }
  mkdirSync(join(out, "results"), { recursive: true });
  const results: Result[] = [];
  let spent = 0;
  const manager = new Manager<Awaited<ReturnType<typeof runners.old.runChild>>>(
    { concurrency: 3, launches: 1000, timeoutMinutes: 10, stalls: defaultStalls }, () => {});

  async function run(name: string, variant: Variant, rep: number) {
    const id = [name, variant, rep].join("-"), saved = join(out, "results", id + ".json");
    if (!existsSync(saved)) {
      if (spent >= plan.cap) return;
      const c = cases[name], work = join(out, "work", id);
      if (!existsSync(work)) {
        prepare(c, work);
      }
      const { side, ...profile } = variants[variant];
      const config = configured(ctx, { ...profile, contextPreset: "Light Worker" });
      if (!config) throw new Error(profile.model + " is unavailable.");
      const result: Result = { case: name, variant, rep, seconds: 0, cost: 0, calls: 0 };
      const done = Promise.withResolvers<void>();
      manager.submit(id, new AbortController().signal, async (signal, recordUsage, recordContext, monitor, controls) => {
        const start = performance.now();
        const usage: Promise<unknown>[] = [];
        try {
          const child = await runners[side].runChild(pi.events, ctx, config,
            c.prompt.replaceAll("{work}", work), work, signal, (pending, stop) => {
              recordUsage(pending, stop);
              usage.push(pending.then(u => { result.cost = u.cost ?? 0; result.partial = u.partial; }));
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
      writeFileSync(saved, JSON.stringify(result, null, 2));
      console.error(id, result.error ?? "done", result.seconds.toFixed(0) + "s", "$" + result.cost.toFixed(4));
    }
    const result: Result = JSON.parse(read(saved));
    spent += result.cost;
    results.push(result);
  }

  // Rotate variants, so none always runs first or beside the same neighbour.
  const names = Object.keys(variants) as Variant[];
  const jobs = Array.from({ length: plan.reps }, (_, rep) => plan.cases.flatMap((name, i) =>
    names.map((_, j) => [name, names[(i + j + rep) % names.length], rep] as const))).flat();
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) await run(...job);
  }));
  const summary = summarize(results, cases) + `\n\n${results.length} runs, $${spent.toFixed(2)}`;
  writeFileSync(join(out, "summary.md"), summary + "\n");
  console.error(summary);
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("child-eval", {
    description: "Run or rescore the child-quality eval in a folder with plan.json",
    handler: (args, ctx) => live(pi, ctx, resolve(args.trim())),
  });
}
