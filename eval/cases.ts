import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Case {
  prompt: string;
  // The parent of this commit is the project the model sees. No later history is included.
  fix?: string;
  // Tests from the fix, run against the model's implementation.
  tests?: string[];
  // Put those tests in the project from the start.
  showTests?: boolean;
  // Files the task allows to change. Read-only when absent.
  edits?: RegExp;
  // Whether the guidance asks for a child. Launches are only judged where it is clear.
  launch: "expected" | "unwanted" | "optional";
  // Written before and after the snapshot commit, respectively.
  setup?(work: string): void;
  change?(work: string): void;
  grade?(answer: string, work: string): boolean;
}

const all = (text: string, checks: RegExp[]) => checks.every(check => check.test(text));

export const cases: Record<string, Case> = {
  search: {
    fix: "223cf59", launch: "expected",
    prompt: "Read only: trace how a newly launched worker gets counted as a usage attempt. Give the source files and symbols for the process spawn wrapper and its caller, and the exact condition and operation that record the attempt.",
    grade: answer => all(answer, [/src\/process\.ts/, /src\/runner\.ts/, /spawnTask/, /runChild/, /child\.pid/, /attempts\.push\(live\)/]),
  },
  known: {
    fix: "897ea02", launch: "unwanted", edits: /^README\.md$/,
    prompt: "Edit only the README cost paragraph. Clarify that when a worker confirms it rejected a prompt before the first model request, the attempt still fails and adds $0 unless an extension recorded startup usage. Keep it concise.",
    grade(_answer, work) {
      const split = (text: string) => {
        const start = text.indexOf("**Cost**"), end = text.indexOf("The amount stays hidden until");
        return { paragraph: text.slice(start, end), rest: text.slice(0, start) + text.slice(end) };
      };
      const before = execFileSync("git", ["show", this.fix + "^:README.md"], { cwd: import.meta.dirname, encoding: "utf8" });
      const { paragraph, rest } = split(readFileSync(join(work, "README.md"), "utf8"));
      return rest === split(before).rest && all(paragraph.replace(/\s+/g, " "), [/reject/i, /confirm/i, /first model request/i, /fail/i, /\$0/, /extension/i, /startup usage/i, /unless|except|other than/i]);
    },
  },
  failing: {
    fix: "655abec", launch: "optional", tests: ["overview"], showTests: true, edits: /^(?!tests\/)/,
    prompt: "A test in tests/overview.test.ts is failing. Find the cause and fix the source. Do not change the tests.",
  },
  log: {
    launch: "optional", setup: work => writeLogs(join(work, "sessions")),
    prompt: `Read only: sessions/ holds saved Pi parent sessions as JSONL. Some launched background children with the pi-child CLI. Report:
- children: how many child tasks finished, whatever their state
- failed: how many of those did not complete
- cost: their total cost in USD, to 3 decimals
- overlap: names of the session files where the parent itself ran rg, grep or find after a child was accepted and before that child's report arrived, sorted
End with one line of JSON: {"children":0,"failed":0,"cost":0,"overlap":["name.jsonl"]}`,
    grade(answer) {
      const json = answer.match(/\{[^{}]*\}/g)?.at(-1);
      try {
        const got = JSON.parse(json ?? "");
        const want = logAnswer();
        return got.children === want.children && got.failed === want.failed && got.cost === want.cost &&
          JSON.stringify(got.overlap) === JSON.stringify(want.overlap);
      } catch {
        return false;
      }
    },
  },
  review: {
    fix: "223cf59", launch: "optional", change: plantBugs,
    prompt: "Read only: review the uncommitted change to src/cli.ts. It is meant to be a refactor with no behavior change. List each regression it introduces, with its effect. Do not report style or issues that were there before.",
    grade: answer => all(answer, [/setTimeout|time[sd]?[ -]?out|\b(?:5|five)[ -]?s(?:ec|\b)|5,?000/i, /["'`]--["'`]|end[- ]of[- ]options|option terminator|double[- ]dash/i]),
  },
  implement: {
    fix: "2bbcd36", launch: "expected", tests: ["reload"], edits: /./,
    prompt: "Migrate the startup preview from pi-context:startup-v1 to the generic system-prompt:preview-v1 event, keeping the preview payload unchanged. Update tests and docs.",
    grade(_answer, work) {
      const [docs, tests] = ["README.md", "tests/reload.test.ts"].map(file => readFileSync(join(work, file), "utf8"));
      return docs.includes("system-prompt:preview-v1") && tests.includes("system-prompt:preview-v1") && !tests.includes("pi-context:startup-v1");
    },
  },
};

// Two regressions behind a harmless rename: waits longer than 5 s lose their
// connection, and a task can no longer start with a dash.
function plantBugs(work: string) {
  const file = join(work, "src/cli.ts");
  let source = readFileSync(file, "utf8");
  for (const [before, after] of [
    ["    if (option === \"--\") break;\n", ""],
    ["      socket.setTimeout(0);\n", ""],
  ]) {
    if (source.split(before).length !== 2) throw new Error("Review fixture changed: " + before);
    source = source.replace(before, after);
  }
  source = source.replace(/\bargv\b/g, "words");
  writeFileSync(file, source);
}

interface Child { state: string; cost: number; overlap: boolean }

// Synthetic, so no private transcript is published. One entry per request in
// each session: stats are incremental and the last entry never has them all.
const sessions: Child[][][] = Array.from({ length: 14 }, (_, i) =>
  i % 4 === 1 ? [] : Array.from({ length: 1 + i % 3 }, (_, request) =>
    Array.from({ length: 1 + (i + request) % 3 }, (_, child) => ({
      state: (i * 5 + request * 3 + child) % 7 === 0 ? "failed" : "completed",
      cost: (11 + (i * 37 + request * 13 + child * 7) % 60) / 1000,
      overlap: child === 0 && request === 0 && i % 3 === 2,
    }))));
const logName = (i: number) => `2026-12-${String(10 + i)}.jsonl`;

export function logAnswer() {
  const children = sessions.flat(2);
  return {
    children: children.length,
    failed: children.filter(c => c.state !== "completed").length,
    cost: +children.reduce((sum, c) => sum + c.cost, 0).toFixed(3),
    overlap: sessions.flatMap((requests, i) => requests.flat().some(c => c.overlap) ? [logName(i)] : []),
  };
}

function writeLogs(dir: string) {
  mkdirSync(dir, { recursive: true });
  sessions.forEach((requests, i) => {
    let time = Date.UTC(2026, 11, 10 + i, 9), count = 0, parentId: string | null = null;
    const lines: string[] = [];
    const add = (entry: object) => {
      time += 3000;
      const id = (i * 4096 + ++count).toString(16).padStart(8, "0");
      lines.push(JSON.stringify({ id, parentId, timestamp: new Date(time).toISOString(), ...entry }));
      parentId = id;
    };
    const message = (role: string, content: object[], rest = {}) => add({ type: "message", message: { role, content, ...rest } });
    const text = (value: string) => ({ type: "text", text: value });
    const bash = (command: string, output: string) => {
      const toolCallId = `call_${i}_${count}`;
      message("assistant", [{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command } }]);
      message("toolResult", [text(output)], { toolCallId, toolName: "bash" });
    };
    const matches = (word: string) => Array.from({ length: 90 }, (_, n) =>
      `src/module-${(n * 7 + i) % 23}.ts:${n * 3 + 1}:  const ${word}${n} = load${word}(options, ${n});`).join("\n");
    lines.push(JSON.stringify({ type: "session", version: 3, id: `session-${i}`, timestamp: new Date(time).toISOString(), cwd: "/work" }));
    const cli = `node '/tmp/pi-child-${i}/pi-child.cjs'`;
    let id = 0;
    for (const [r, children] of (requests.length ? requests : [[], []]).entries()) {
      message("user", [text(`Request ${r + 1}: tidy module ${i + r}. See the pi-child notes.`)]);
      bash("rg -n Options src", matches("Options"));
      const tasks = children.map(({ state, cost, overlap }) => {
        const taskId = ++id;
        const output = state === "completed" ? `Module ${taskId} loads its options twice.\n` + matches("Loader") : "Provider error.";
        bash(`${cli} run 'Find where module ${taskId} loads options'`, `Light Child #${taskId} accepted.`);
        bash(overlap ? "grep -rn loadOptions src" : "git status --short", overlap ? matches("loadOptions") : " M src/module-1.ts");
        bash(`${cli} wait`, `Light Child #${taskId} ${state}:\n${output}`);
        return { taskId, tier: "light", name: `Find where module ${taskId} loads options`, state, elapsed: 30000, output, cost };
      });
      bash("sed -n 1,80p src/module-1.ts", matches("Reader"));
      message("assistant", [text("Done.")]);
      if (tasks.length) {
        add({ type: "custom", customType: "pi-child-stats", data: {
          completed: requests.slice(0, r + 1).flat().filter(c => c.state === "completed").length,
          failed: requests.slice(0, r + 1).flat().filter(c => c.state !== "completed").length,
          launches: tasks.length, lastId: id, tasks,
        } });
      }
    }
    writeFileSync(join(dir, logName(i)), lines.join("\n") + "\n");
  });
}
