import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Regressions among harmless renames and rewrites.
const planted: Record<string, Record<string, [string, string][]>> = {
  bugs: { // Four.
    "src/usage.ts": [
      ["if (price.partial || !Number.isFinite(sum)) total.partial = true;", "if (!Number.isFinite(sum)) total.partial = true;"],
      ["    // An overlong draft is a report, not work. Its rewrite is billed, but never counted as saved context.\n" +
        "    if (entry?.type === \"custom_message\" && entry.customType === rewriteType) this.pendingText = 0;\n", ""],
      ["const placeholder =", "const empty ="],
      ["cost: placeholder ?", "cost: empty ?"],
    ],
    "src/context.ts": [
      ["    if (signal.aborted) abort();\n", ""],
      ["    if (preset !== \"Default\") {\n      throw new Error(`Cannot load Pi Context preset \"${preset}\". Check /pi-child and Pi Context 0.36.0+.`);\n    }\n", ""],
      ["const deadline = new AbortController();", "const limit = new AbortController();"],
      ["deadline.abort(", "limit.abort("],
      ["[signal, deadline.signal]) : deadline.signal", "[signal, limit.signal]) : limit.signal"],
    ],
  },
  regressions: { // Six, each a plausible simplification.
    "src/manager.ts": [
      ["    this.limits = limits;\n    this.drain();\n", "    this.limits = limits;\n"],
      ["this.tasks.filter(task => task.result)", "this.tasks.filter(task => task.state === \"queued\" || task.state === \"running\")"],
      ["    const { completed, failed, launches, lastFinished } = this;\n" +
        "    // Wait for usage only at persistence time, never on the result-delivery path.\n" +
        "    await Promise.all(tasks.map(task => task.accounting));\n",
      "    // Wait for usage only at persistence time, never on the result-delivery path.\n" +
        "    await Promise.all(tasks.map(task => task.accounting));\n" +
        "    const { completed, failed, launches, lastFinished } = this;\n"],
      ["task.partial = !saved || saved.partial;", "task.partial = !!totals?.partial;"],
      ["const expired = Promise.withResolvers<undefined>();", "const grace = Promise.withResolvers<undefined>();"],
      ["setTimeout(expired.resolve, 1000)", "setTimeout(grace.resolve, 1000)"],
      ["Promise.race([usage, expired.promise])", "Promise.race([usage, grace.promise])"],
      ["      if (task.state !== \"queued\") {\n        task.finishedAt", "      if (task.startedAt !== undefined) {\n        task.finishedAt"],
    ],
    "src/stalls.ts": [
      ["const tool = this.tools.values().next().value;", "const tool = [...this.tools.values()].at(-1);"],
      ["const budget = this.minutes * 60_000;", "const total = this.minutes * 60_000;"],
      ["const remaining = this.start + budget - now;", "const remaining = this.start + total - now;"],
      ["const runtime = due(this.start, budget * s.runtimeFinal", "const runtime = due(this.start, total * s.runtimeFinal"],
      ["due(this.start, budget * s.runtimeNotify", "due(this.start, total * s.runtimeNotify"],
      ["due(this.start, budget * s.runtimeWarn", "due(this.start, total * s.runtimeWarn"],
    ],
    "src/process.ts": [
      ["if (!windows && child.exitCode !== 0) killAll();", "if (!windows && child.exitCode) killAll();"],
      ["let exited = false, stopping = false, settled = false;", "let exited = false, stopping = false, done = false;"],
      ["      if (settled) return;\n      settled = true;", "      if (done) return;\n      done = true;"],
      ["    function forceStop() {\n      if (settled) return;", "    function forceStop() {\n      if (done) return;"],
      ["if (stopping || settled) return;", "if (stopping || done) return;"],
    ],
  },
};

export const plant = (name: string) => (work: string) => {
  for (const [path, edits] of Object.entries(planted[name])) {
    let source = readFileSync(join(work, path), "utf8");
    for (const [before, after] of edits) {
      if (source.split(before).length !== 2) throw new Error("Bug fixture changed: " + before);
      source = source.replace(before, () => after);
    }
    writeFileSync(join(work, path), source);
  }
};
