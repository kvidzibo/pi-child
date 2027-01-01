// See README.md. "live" uses real model quota. "fixtures" and "score" are offline.
import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, constants, cpSync, existsSync, fstatSync, globSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import lockfile from "proper-lockfile";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { addPrice, type Price } from "../src/usage.ts";
import { cases, logAnswer, suite, type Case } from "./cases.ts";
import { intact, measure, peeked, replies, summarize, type Row } from "./measure.ts";

const models: Record<string, { model: string; thinking: string }> = {
  astra: { model: "openai-codex/gpt-6.3-astra", thinking: "medium" },
  opus: { model: "claude-bridge/claude-opus-5-6", thinking: "low" },
  "opus-high": { model: "claude-bridge/claude-opus-5-6", thinking: "high" },
};
const childSettings = {
  model: "claude-bridge/claude-sonnet-5-6", thinking: "low",
  concurrency: 5, launches: 90, timeoutMinutes: 10,
};
const system = "Work only in the current project. Do not commit, install, access the network or change settings. " +
  "Dependencies are installed. Use targeted tests, not the full suite. Keep the final answer concise.";

const prompts = (c: Case) => [c.prompt, ...c.followUps ?? []];

const repo = resolve(import.meta.dirname, "..");
const deps = realpathSync(join(repo, "node_modules"));
const node = realpathSync(process.execPath);
const agent = join(homedir(), ".pi/agent");
const read = (path: string) => readFileSync(path, "utf8");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1e8 });

function unpack(ref: string, dir: string, paths: string[] = []) {
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-xf", "-"], { cwd: dir, input: execFileSync("git", ["archive", ref, ...paths], { cwd: repo, maxBuffer: 1e8 }) });
}

function addTests({ fix, tests = [] }: Case, work: string) {
  for (const name of tests) writeFileSync(join(work, `tests/${name}.test.ts`), git(repo, "show", `${fix}:tests/${name}.test.ts`));
}

// What the model sees: one commit, plus an uncommitted change when reviewing.
function prepare(c: Case, work: string) {
  const base = c.base ?? (c.fix && c.fix + "^");
  if (base) unpack(base, work);
  if (c.showTests) addTests(c, work);
  c.setup?.(work);
  git(work, "init", "-q", "-b", "trial");
  git(work, "add", ".");
  git(work, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Initial snapshot");
  c.change?.(work);
}

// For model-written paths. Never follow a link, wait on a pipe or load a huge file.
function readRegular(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (stat.isFile() && stat.size <= 64 * 1024 * 1024) return { data: readFileSync(fd), executable: !!(stat.mode & 0o111) };
  } finally {
    closeSync(fd);
  }
}

// Never run Git on a finished project: its config is model-written and can run commands.
function snapshot(work: string) {
  const files: Record<string, string> = {};
  const visit = (dir: string) => {
    for (const entry of readdirSync(join(work, dir), { withFileTypes: true })) {
      const path = join(dir, entry.name), file = join(work, path);
      if (path === ".git" || path === "node_modules") continue;
      if (entry.isDirectory()) visit(path);
      else if (entry.isSymbolicLink()) files[path] = "link " + readlinkSync(file);
      else {
        const content = readRegular(file);
        files[path] = content ? createHash("sha256").update(content.data).digest("hex") + (content.executable ? "x" : "") : "special";
      }
    }
  };
  visit("");
  return files;
}

function changed(before: Record<string, string>, after: Record<string, string>) {
  return Object.keys({ ...before, ...after }).filter(path => before[path] !== after[path]);
}

function box(work: string, extra: string[], command: string[]) {
  const mounts = ["/usr", "/etc/ssl/certs", "/etc/resolv.conf", "/etc/nsswitch.conf", "/etc/hosts", "/etc/passwd", "/etc/group"];
  return ["--die-with-parent", "--unshare-pid", "--unshare-ipc", "--new-session", "--clearenv",
    ...mounts.flatMap(path => ["--ro-bind", path, path]),
    ...["bin", "lib", "lib64"].flatMap(path => ["--symlink", "usr/" + path, "/" + path]),
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/run",
    "--ro-bind", node, "/local/node", "--bind", work, "/work", "--ro-bind", deps, "/work/node_modules",
    "--setenv", "PATH", "/local:/usr/bin:/bin", "--setenv", "HOME", "/home/eval", "--setenv", "LANG", "C.UTF-8",
    "--chdir", "/work", ...extra, ...command];
}

// Model-written code runs here, so keep it offline and away from the real home.
function passes(c: Case, work: string) {
  const dir = mkdtempSync(join(tmpdir(), "pi-child-grade-"));
  try {
    unpack(c.fix!, dir);
    for (const path of ["index.ts", "src", "bin"]) {
      rmSync(join(dir, path), { recursive: true });
      cpSync(join(work, path), join(dir, path), { recursive: true });
    }
    const files = c.tests!.map(name => `tests/${name}.test.ts`);
    const result = spawnSync("bwrap", box(dir, ["--unshare-net", "--dir", "/home/eval"], ["node", "--test", ...files]),
      { timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 1e8 });
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new Error("bwrap is not installed.");
    return result.status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function correct(c: Case, work: string, initial: Run["initial"], answer: string) {
  try {
    const after = snapshot(work);
    // Reject links and pipes before a check follows them out of the project.
    return changed(initial, after).every(path => c.edits?.test(path) && !/^(link|special)/.test(after[path] ?? "")) &&
      (!c.grade || c.grade(answer, work)) && (!c.tests || passes(c, work));
  } catch (error) {
    // The model removed, replaced or locked a file the check needs.
    if (!(error as NodeJS.ErrnoException).code) throw error;
    console.warn("Marked incorrect:", (error as Error).message);
    return false;
  }
}

function fixtures() {
  const dir = mkdtempSync(join(tmpdir(), "pi-child-fixtures-"));
  try {
    for (const [name, c] of Object.entries(cases)) {
      const work = join(dir, name);
      prepare(c, work);
      const solved = join(dir, name + "-solved");
      if (c.tests) unpack(c.fix!, solved);
      const ok = c.tests ? !passes(c, work) && passes(c, solved)
        : name === "log" ? c.grade!(JSON.stringify(logAnswer()), work) : !c.grade!("", work);
      console.log(name, ok ? "ok" : "BROKEN");
      if (!ok) process.exitCode = 1;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Plan { refs: string[]; old: string; new: string; oldRule: string; newRule: string; pi: string; models: typeof models; childSettings: typeof childSettings }
interface Run { model: string; variant: "old" | "new"; case: string; rep: number; status: number | null; seconds: number; initial: Record<string, string> }

// Only for sessions that have ended. Sandboxes can write to these paths.
function transcripts(root: string) {
  let torn = false;
  const load = (pattern: string) => globSync(pattern, { cwd: join(root, "home/.pi/agent") }).map(name => {
    const file = join(root, "home/.pi/agent", name), entries: SessionEntry[] = [];
    try {
      const content = realpathSync(dirname(file)) === dirname(file) ? readRegular(file) : undefined;
      if (!content) throw new Error("Not a regular file.");
      for (const line of content.data.toString().trim().split("\n")) {
        try {
          const entry = JSON.parse(line);
          // Reject shapes that cannot be measured.
          measure("log", [entry], [[entry]]);
          peeked([[entry]]);
          if (typeof entry.type !== "string" || typeof entry.timestamp !== "string") throw new Error("Invalid entry.");
          entries.push(entry);
        } catch {
          // Keep the rest: its cost still counts.
          torn = true;
        }
      }
    } catch {
      torn = true;
    }
    return entries;
  });
  const parent = load("sessions/*/*.jsonl").flat(), children = load("pi-child/sessions/*/*.jsonl");
  return { parent, children, torn };
}

// One damaged transcript must not stop the batch from being scored.
function inspect(root: string, name: string) {
  try {
    const { parent, children, torn } = transcripts(root);
    const measured = measure(name, parent, children);
    const answers = replies(parent);
    const damaged = torn || !intact(parent, children, prompts(cases[name]).length);
    return { ...measured, partialCost: measured.partialCost || damaged, peeked: peeked([parent, ...children]), damaged, answers };
  } catch (error) {
    console.warn("Unreadable transcript in", root, (error as Error).message);
    return { ...measure(name, [], []), partialCost: true, peeked: false, damaged: true, answers: [] };
  }
}

const runs = (out: string) => globSync("runs/*/run.json", { cwd: out }).sort().map(file =>
  ({ root: dirname(join(out, file)), run: JSON.parse(read(join(out, file))) as Run }));

async function session(out: string, plan: Plan, model: string, name: string, rep: number, variant: "old" | "new") {
  const root = join(out, "runs", [model, name, rep, variant].join("-"));
  if (existsSync(join(root, "run.json"))) return;
  // Keep an interrupted session: its cost still counts toward the cap.
  if (existsSync(root)) renameSync(root, join(out, "interrupted", `${Date.now()}-${model}-${name}-${rep}-${variant}`));
  const work = join(root, "work"), home = join(root, "home"), config = join(home, ".pi/agent");
  mkdirSync(work, { recursive: true });
  prepare(cases[name], work);
  const initial = snapshot(work);
  mkdirSync(config, { recursive: true });
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(config, "pi-child.json"), JSON.stringify(childSettings));
  writeFileSync(join(config, "claude-bridge.json"), JSON.stringify({ provider: { systemPromptPreset: false, userSettings: false } }));
  // Children load extensions from settings, and need the bridge to reach Claude.
  writeFileSync(join(config, "settings.json"), JSON.stringify({ packages: ["/bridge/node_modules/pi-claude-bridge"] }));
  const rule = model.startsWith("opus") ? plan[`${variant}Rule`] + "\n" : "";
  const args = box(work, [
    "--setenv", "PI_SKIP_VERSION_CHECK", "1", "--bind", home, "/home/eval",
    "--ro-bind", join(agent, "auth.json"), "/home/eval/.pi/agent/auth.json", "--ro-bind", join(agent, "bin/rg"), "/local/rg",
    "--ro-bind", join(agent, "install/releases", plan.pi), "/pi",
    "--ro-bind", join(agent, "npm/node_modules"), "/bridge/node_modules",
    "--ro-bind", join(homedir(), ".claude/.credentials.json"), "/home/eval/.claude/.credentials.json",
    "--ro-bind", join(out, "extensions", variant), "/extension", "--ro-bind", deps, "/extension/node_modules",
  ], ["node", "/pi/node_modules/.bin/pi", "--print", "--no-approve", "--no-context-files", "--no-extensions", "-e", "/extension/index.ts",
    "-e", "/bridge/node_modules/pi-claude-bridge",
    "--model", models[model].model, "--thinking", models[model].thinking, "--append-system-prompt", rule + system, ...prompts(cases[name])]);
  const start = Date.now();
  const child = spawn("bwrap", args, { stdio: ["ignore", "pipe", "pipe"], timeout: prompts(cases[name]).length * 15 * 60_000, killSignal: "SIGKILL" });
  let answer = "", errors = "";
  child.stdout.on("data", chunk => { answer += chunk; });
  child.stderr.on("data", chunk => { errors += chunk; });
  const status = await new Promise<number | null>((done, fail) => child.on("error", fail).on("close", done));
  const seconds = (Date.now() - start) / 1000;
  writeFileSync(join(root, "answer.txt"), answer);
  writeFileSync(join(root, "errors.log"), errors);
  save(join(root, "run.json"), { model, variant, case: name, rep, status, seconds, initial } satisfies Run);
  console.log(model, name, rep, variant, "exit", status, Math.round(seconds) + "s");
}

function spent(roots: string[]) {
  const total: Price = { cost: 0 };
  for (const root of roots) {
    const { cost, partialCost } = inspect(root, "search");
    addPrice(total, { cost, partial: partialCost });
  }
  return { cost: total.cost!, partial: !!total.partial };
}
const attempts = (out: string) => globSync("{runs,interrupted}/*", { cwd: out }).map(path => join(out, path));

// An interrupted write must not look finished when resuming.
function save(file: string, data: unknown) {
  writeFileSync(file + ".tmp", JSON.stringify(data, null, 2) + "\n");
  renameSync(file + ".tmp", file);
}

async function live(out: string, options: { old: string; new: string; "old-rule"?: string; "new-rule"?: string; models: string; cases: string; reps: string; cap: string }) {
  const rule = (file?: string) => file ? read(file).trim() : "";
  const commit = (ref: string) => git(repo, "rev-parse", ref + "^{commit}").trim();
  const pi = readdirSync(join(agent, "install/releases")).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1)!;
  const plan: Plan = { refs: [options.old, options.new], old: commit(options.old), new: commit(options.new), oldRule: rule(options["old-rule"]), newRule: rule(options["new-rule"]),
    pi, models, childSettings };
  const names = [...new Set(options.models.split(","))], selected = [...new Set(options.cases.split(","))];
  const reps = Number(options.reps), cap = Number(options.cap);
  if (names.some(name => !models[name]) || selected.some(name => !cases[name]) || !Number.isSafeInteger(reps) || reps < 1 || !(cap > 0)) throw new Error("Unknown model or case, or invalid --reps or --cap.");
  if (names.some(name => name.startsWith("opus")) && !options["new-rule"]) console.warn("No Opus rule given. Results will not reflect sessions that load one.");
  // Resuming with other guidance would mix two experiments.
  const file = join(out, "plan.json");
  if (existsSync(file)) {
    // Branches can move between runs. Keep the commits this one started with.
    const saved = JSON.parse(read(file)) as Plan;
    // Models added since the run started don't change it.
    Object.assign(plan, { old: saved.old, new: saved.new, models: Object.fromEntries(Object.entries(models).filter(([name]) => name in saved.models)) });
    if (!isDeepStrictEqual(saved, plan) || !names.every(name => name in saved.models)) throw new Error(out + " holds a run with a different setup. Choose another --out.");
  } else {
    if (existsSync(out) && readdirSync(out).length) throw new Error(out + " is not empty and has no plan.json. Choose another --out.");
    save(file, plan);
  }
  console.log(`old ${plan.old.slice(0, 7)}, new ${plan.new.slice(0, 7)}`);
  for (const variant of ["old", "new"] as const) {
    const dir = join(out, "extensions", variant), temp = dir + ".tmp";
    if (existsSync(dir)) continue;
    rmSync(temp, { recursive: true, force: true });
    // Only what the extension loads. The rest includes this eval's answers.
    unpack(plan[variant], temp, ["index.ts", "src", "bin", "package.json"]);
    mkdirSync(join(temp, "node_modules"));
    renameSync(temp, dir);
  }
  for (const dir of ["runs", "interrupted"]) mkdirSync(join(out, dir), { recursive: true });
  const pairs = Array.from({ length: reps }, (_, i) => i + 1).flatMap(rep => selected.flatMap(name => names.map(model => ({ model, name, rep }))));
  // Reading a running session would race with its sandbox, so its cost counts once it ends.
  const active = new Set<string>();
  // Old and new run side by side, so provider load affects both.
  const lane = async () => {
    for (let pair = pairs.shift(); pair; pair = pairs.shift()) {
      const { cost } = spent(attempts(out).filter(root => !active.has(root)));
      if (cost >= cap) {
        console.log(`Stopped at $${cost.toFixed(2)}. Rerun with a higher --cap to continue.`);
        pairs.length = 0;
        return;
      }
      const { model, name, rep } = pair;
      await Promise.all((["old", "new"] as const).map(async variant => {
        const root = join(out, "runs", [model, name, rep, variant].join("-"));
        active.add(root);
        await session(out, plan, model, name, rep, variant);
        active.delete(root);
      }));
    }
  };
  await Promise.all([lane(), lane()]);
}

function score(out: string) {
  const rows = runs(out).map(({ root, run }): Row => {
    const { status, initial, ...rest } = run;
    const { peeked, answers, ...measured } = inspect(root, run.case);
    const answer = cases[run.case].followUps ? answers.join("\n\n") : read(join(root, "answer.txt"));
    return { ...rest, ...measured, correct: status === 0 && !peeked && !measured.damaged &&
        correct(cases[run.case], join(root, "work"), initial, answer) };
  });
  save(join(out, "scores.json"), rows);
  console.table(rows.map(({ model, case: name, rep, variant, correct, launches, whileRunning, repeated, cutOff, cost, contextGrowth, seconds }) =>
    ({ model, case: name, rep, variant, correct, launches, whileRunning, repeated, cutOff, cost: +cost.toFixed(3), contextGrowth, seconds: Math.round(seconds) })));
  for (const row of rows.filter(row => row.damaged)) console.log("Damaged transcript or no delegation guidance:", row.model, row.case, row.rep, row.variant);
  if (rows.some(row => row.partialCost)) console.log("Some requests have no recorded cost, so totals are lower bounds.");
  const lost = spent(attempts(out).filter(root => !existsSync(join(root, "run.json"))));
  if (lost.cost || lost.partial) console.log(`Interrupted sessions cost ${lost.partial ? "at least " : ""}another $${lost.cost.toFixed(2)}, not shown in the tables.`);
  for (const { model, stats, result } of summarize(rows)) {
    console.log(`\n${model}: ${result}`);
    console.table(stats);
  }
}

const { positionals: [mode], values } = parseArgs({ allowPositionals: true, options: {
  out: { type: "string" }, old: { type: "string", default: "origin/main" }, new: { type: "string", default: "HEAD" },
  "old-rule": { type: "string" }, "new-rule": { type: "string" },
  models: { type: "string", default: "astra" }, cases: { type: "string", default: suite.join() },
  reps: { type: "string", default: "2" }, cap: { type: "string", default: "10" },
} });
// Transcripts and copied work are private.
process.umask(0o077);
if (mode === "fixtures") fixtures();
else if ((mode === "live" || mode === "score") && values.out) {
  mkdirSync(values.out, { recursive: true });
  const out = realpathSync(values.out);
  // Another command on this directory would treat its running sessions as interrupted.
  const release = await lockfile.lock(out, { stale: 10 * 60_000 });
  try {
    if (mode === "live") await live(out, values);
    score(out);
  } finally {
    await release();
  }
} else throw new Error("Usage: node eval/run.ts fixtures | live --out DIR [options] | score --out DIR");
