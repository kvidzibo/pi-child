import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cases } from "./cases.ts";

export interface ChildCase {
  // {work} is replaced by the project folder.
  prompt: string;
  ref: string;
  // Another local repository. Only in cases.local.json.
  repo?: string;
  // Clone with history instead of one snapshot commit.
  history?: boolean;
  // Patterns, one for each part a complete answer covers.
  parts: string[];
  change?(work: string): void;
}

// Four regressions among harmless renames.
const planted: Record<string, [string, string][]> = {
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
};

export const childCases: Record<string, ChildCase> = {
  review: {
    ref: cases.review.fix + "^", change: cases.review.change, prompt: cases.review.prompt,
    parts: [/setTimeout|\b(?:5|five)[ -]?s(?:ec|\b)|5,?000/.source, /["'`]--["'`]|end[- ]of[- ]options|option terminator|double[- ]dash/.source],
  },
  bugs: {
    ref: "a450f0a",
    prompt: "Read only: find real bugs in the uncommitted changes under src/. They are meant to be a cleanup with no behavior change. " +
      "Check every changed file and its callers. For each bug give file:line, trigger and effect. Do not report style or issues that were there before. At most 500 words.",
    parts: [/addPrice|price\.partial/.source, /rewrite|overlong|draft/.source,
      /untilAborted|already[- ]aborted|signal\.aborted/.source, /launchPlan|unfiltered|Cannot load|missing preset|preset !== /.source],
    change(work) {
      for (const [path, edits] of Object.entries(planted)) {
        let source = readFileSync(join(work, path), "utf8");
        for (const [before, after] of edits) {
          if (source.split(before).length !== 2) throw new Error("Bug fixture changed: " + before);
          source = source.replace(before, () => after);
        }
        writeFileSync(join(work, path), source);
      }
    },
  },
};
