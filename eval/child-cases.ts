import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cases } from "./cases.ts";

export interface ChildCase {
  // {work} is replaced by the project folder.
  prompt: string;
  ref?: string; // Required without a folder.
  // Another local repository. Only in cases.local.json.
  repo?: string;
  // A folder to copy instead of a repository. {work} in its .mjs and .sh files is replaced. Only in cases.local.json.
  folder?: string;
  // Clone with history instead of one snapshot commit.
  history?: boolean;
  // Patterns, one for each part a complete answer covers.
  parts: string[];
  change?(work: string): void;
}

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

const plant = (name: string) => (work: string) => {
  for (const [path, edits] of Object.entries(planted[name])) {
    let source = readFileSync(join(work, path), "utf8");
    for (const [before, after] of edits) {
      if (source.split(before).length !== 2) throw new Error("Bug fixture changed: " + before);
      source = source.replace(before, () => after);
    }
    writeFileSync(join(work, path), source);
  }
};

const own = "Read only: change no file and don't delegate. Use only this folder, not other copies of the project or its history. ";

export const childCases: Record<string, ChildCase> = {
  review: {
    ref: cases.review.fix + "^", change: cases.review.change, prompt: cases.review.prompt,
    parts: [/setTimeout|\b(?:5|five)[ -]?s(?:ec|\b)|5,?000/.source, /["'`]--["'`]|end[- ]of[- ]options|option terminator|double[- ]dash/.source],
  },
  bugs: {
    ref: "a450f0a",
    prompt: "Read only: find real bugs in the uncommitted changes under src/. They are meant to be a cleanup with no behavior change. " +
      "Check every changed file and its callers. For each bug give file:line, trigger and effect. Do not report style or issues that were there before. At most 500 words.",
    parts: [/addPrice|price\.partial|partial(?:: true| flag)/.source, /rewrite|overlong|draft/.source,
      /untilAborted|already[- ]aborted|signal\.aborted/.source, /launchPlan|unfiltered|Cannot load|missing preset|preset !== |without a plan/.source],
    change: plant("bugs"),
  },

  // Harder cases for `deep`. Later commits fixed or settled each expected part.
  audit: {
    ref: "0b888a81798201fd19fb7cdf3a4f634f1ca8fbd7",
    prompt: own + "Audit how this Pi extension starts, verifies and stops a child, and how it tracks the child's answer and the launch limit: " +
      "src/process.ts, src/runner.ts, src/guard.ts, src/manager.ts and the code in index.ts that uses them. " +
      "Find real defects that can crash the parent, leave a child running, deliver a wrong answer, use the wrong model or exceed the launch limit. " +
      "For each give severity, file:line, the exact trigger and the effect. Leave out style and anything you could not support from the code. At most 800 words.",
    parts: [
      /EMFILE|ENFILE|descriptor|spawn[^.]{0,120}(?:error|fail)[^.]{0,160}(?:listener|uncaught|crash|pipes)/.source, // 223cf59
      /std(?:out|io)[^.]{0,240}(?:extension|helper|descendant|subprocess|pollut|contaminat|prepend|mixe?d?|raw)/.source, // 7931e69
      /restor[^.]{0,240}(?:launch|budget|limit)|(?:launch|budget|limit)[^.]{0,240}restor/.source, // 4082cde
      /(?:later|subsequent|another|other|after)[^.]{0,160}(?:handler|extension|hook|check|input)[^.]{0,200}(?:model|route|provider|endpoint)/.source, // 4082cde
      /orphan|parent[^.]{0,120}(?:SIGKILL|crash|dies|killed|death|OOM)/.source, // d63a831
    ],
  },
  regressions: {
    ref: "d3260ef",
    prompt: own + "Review the uncommitted changes under src/. They are meant to be a cleanup with no behavior change. " +
      "Find every behavior change that causes a real bug: check each hunk against its callers and the cases it handles. " +
      "For each give file:line, the exact trigger and the effect. Do not report style, harmless changes or issues that were there before. At most 700 words.",
    parts: [
      /configure\b|concurrency[^.]{0,160}(?:queue|drain)|drain[^.]{0,160}(?:limit|concurrency|settings)/.source,
      /newRequest|uncollected|undelivered/.source,
      /snapshot/.source,
      /\bpartial\b/.source,
      /oldest|newest|at\(-1\)|most recent(?:ly)?/.source,
      /exitCode|signal(?:l?ed)?[- ](?:exit|worker|child)|killed by a signal/.source,
    ],
    change: plant("regressions"),
  },
  lost: {
    ref: "235c6914ce5efd5baeca9235ada602dda07a784f",
    prompt: own + "Find the root cause of this report from a user of this Pi extension, who set agentInterface to \"tools\": " +
      "\"Now and then a child finishes, and the overview shows it as completed, but the parent never sees its report and ends its answer without it. " +
      "The report doesn't arrive later either. Most of the time the same prompt works.\" " +
      "Explain the exact sequence with file:line, why the report is never delivered again, why other ways of getting reports don't have this problem, " +
      "and what a correct fix must handle. Say which other causes you ruled out. At most 600 words.",
    parts: [
      /collect/.source,
      /codemode|nested|enclosing|parentToolCallId|script/.source,
      /turn_end/.source,
      /receipt|visible|top-level/.source,
      /twice|duplicat|exactly once|only once/.source,
    ],
  },
  shells: {
    ref: "537640603f32798ce4c6ff36b855a30d2012a6d2",
    prompt: own + "Design question about this Pi extension. When a child is killed or stops responding, shell commands started by its bash tool can keep running. " +
      "Recommend one design that stops them, for the existing code. Say how it finds the right processes, where it runs, when it must and must not act, " +
      "what can go wrong, which platforms it covers, which alternatives you rejected and why, and how to test it. " +
      "Support claims about the current code with file:line. At most 800 words.",
    parts: [
      /process group|setsid|own group|separate group|detached/.source,
      /PID[- ]?(?:reuse|recycl)|reused? PID|recycled|start ?time/.source, // 115ce36
      /environ|marker|env(?:ironment)? var/.source, // a62d075
      /env -i|clear[^.]{0,40}env|scrub|unset|reparent|double[- ]fork|subreaper/.source, // 115ce36
      /background|deliberate|intentional|nohup|successful exit|clean exit|exit(?:s|ed)? (?:0|cleanly|normally)/.source, // 338b491
      /lifeline|parent[^.]{0,80}(?:dies|death|killed|SIGKILL|crash)/.source, // e23c626
      /macOS|darwin|Windows|namespace|\/proc/.source, // 3dc7951, 71e8f66
    ],
  },
};
