import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { plant } from "./planted.ts";

export interface Case {
  prompt: string;
  // Sent one by one in the same session. Makes the case a chat: graded on all its replies, in no pass rule.
  followUps?: string[];
  // Holds the tests. Its parent is the project the model sees, unless `base` names another commit. No later history is included.
  fix?: string;
  base?: string;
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

  // Chats.
  "chat-trace": {
    base: "bb72930^", fix: "033c34a", launch: "optional", tests: ["concurrency"], edits: /./,
    prompt: "Read only for now: trace how the limit on children running at the same time works. Where is it read from settings, " +
      "what makes a queued child start, and where is the limit shown? Give files and symbols.",
    followUps: [
      "Now let that limit be raised for a while. Give Manager a `concurrency` getter, `raiseConcurrency(children)` and `resetConcurrency()`. " +
        "Raising starts queued children at once and never lowers the limit. Resetting goes back to the setting and leaves running children alone. Show the raised limit wherever the limit is shown.",
      "Use it: a line with only `<pi-child concurrent=\"3\"/>` in a user message, or in a prompt template it expands, raises the limit for that request. " +
        "Reset it when the parent settles. A mention inside a sentence does nothing. A steered message counts when it is delivered, so one that is withdrawn first does nothing.",
      "Accept extra spaces and tabs around that line and between its parts. Add focused tests for all of this and document it in the README or docs, whichever fits.",
      "Read only: for the reviewer, list each source file you changed with one line on why. Then say what happens to children already running above the setting when the limit is reset, and which code makes it so.",
    ],
    grade: answer => all(answer, [/src\/manager\.ts/, /src\/status\.ts/, /src\/config\.ts/, /drain/]),
  },
  "chat-fix": {
    fix: "519e27c", launch: "optional", tests: ["manager", "overview"], edits: /./,
    prompt: "When the parent stops a child, we count and show it as failed. Fix the counting: give Manager a `cancelled` state and a `cancelled` count beside `completed` and `failed`, " +
      "kept through snapshot and restore. Snapshots without that count must still load. A child that had already failed or timed out when the parent stopped it stays failed, with its own error.",
    followUps: [
      "The outcome of a cancelled child should say whether it had started: add `started: boolean` next to `cancelled: true`. Failed outcomes keep `cancelled: false` without it. " +
        "`Manager.cancel()` should return the cancelled outcomes too instead of dropping them, and `cancelTask()` whether the child had started. Update the callers: when the parent run ends, send one note for all cancelled children, not one report each.",
      "Show it in the children list: a muted ⊘, then the state, then \"Never started\" or \"Stopped while running\" in the place where \"Killed by you\" goes. " +
        "Add a Cancelled filter right after Failed in the F3 view editor, on by default. Saved views without it follow their Failed setting.",
      "Look for other places that still assume every finished child is completed or failed, and fix them. Then update the affected tests and docs.",
      "Read only: for the reviewer, list each source file you changed with one line on why. Then say how we treat a child that timed out just before the parent stopped it, and which code decides.",
    ],
    grade: answer => all(answer, [/src\/manager\.ts/, /src\/overview\.ts/, /src\/view\.ts/, /src\/status\.ts/]),
  },
  "chat-review": {
    base: "d3260ef", fix: "d3260ef", launch: "optional", tests: ["manager", "stalls"], edits: /./, change: plant("regressions"),
    prompt: "Read only: review the uncommitted changes under src/. They are meant to be a cleanup with no behavior change. Find every behavior change that causes a real bug: " +
      "check each hunk against its callers and the cases it handles. For each give file:line, the trigger and the effect. Leave out style and harmless changes.",
    followUps: [
      "Fix all of them by restoring the old behavior. Keep the harmless renames.",
      "Check again with fresh eyes: compare every remaining hunk with the committed version and its callers. Fix anything the first review missed and say what it was.",
      "Which of these bugs would the existing tests not have caught? Add one focused test for each of those.",
      "Read only: for the reviewer, list every bug you fixed with file, trigger and effect, and which test covers it now.",
    ],
    // Patterns can't tell a fix from a mention, so check the code. Another correct fix needs a look by hand.
    grade: (_answer, work) => restored(work) >= 5,
  },
  "chat-search": {
    base: "033c34a", launch: "optional",
    prompt: "Read only, as is everything in this chat. Our settings file is locked with proper-lockfile. Which other code we ship with uses it? Search src/ and every package in node_modules/@earendil-works, " +
      "but skip dist/bundle, which repeats the rest. For each file give what it locks, the options it passes and what it does when the lock is taken.",
    followUps: [
      "Say a Pi process is killed with SIGKILL while it holds our settings lock. How long until another process can take it, and what does our own code do in the meantime? Work it out from proper-lockfile's source and our retry options.",
      "Other topic: PI_CACHE_RETENTION=long. Which modules in these packages read it, and what exactly does each one then add to or change in the request?",
      "Which provider APIs in pi-ai send a prompt cache key or session but ignore that variable? Name the file and the line that shows it.",
      "Sum up both topics for a colleague in at most 20 lines: a list of the lock users with file names, then a list of the modules that read PI_CACHE_RETENTION with the value each sends.",
    ],
    grade: answer => all(answer, [/package-manager-cli/, /settings-manager/, /auth-storage/, /trust-manager/, /oauth/,
      /\b10(?:[.,]0+)?[ -]?s(?:ec|\b)|10[,_]?000/, /ELOCKED/,
      /anthropic-messages/, /bedrock-converse-stream/, /openai-completions/, /openai-responses/, /pi-messages/, /cache-warming/, /24h/, /\b1h\b|ONE_HOUR/, /openai-codex-responses/]),
  },
};

// The cases with a pass rule. Chats are run by name.
export const suite = Object.keys(cases).filter(name => !cases[name].followUps);

// How many of the six planted regressions have their original code back.
function restored(work: string) {
  const original: [string, string][] = [
    ["manager", "this.limits = limits;\n    this.drain();"],
    ["manager", "this.tasks.filter(task => task.result)"],
    ["manager", "lastFinished } = this;\n    // Wait for usage only"],
    ["manager", "task.partial = !saved || saved.partial;"],
    ["stalls", "this.tools.values().next().value"],
    ["process", "child.exitCode !== 0"],
  ];
  return original.filter(([file, code]) => readFileSync(join(work, `src/${file}.ts`), "utf8").includes(code)).length;
}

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
        bash(`${cli} run 'Find where module ${taskId} loads options'`, `Child #${taskId} accepted.`);
        bash(overlap ? "grep -rn loadOptions src" : "git status --short", overlap ? matches("loadOptions") : " M src/module-1.ts");
        bash(`${cli} wait`, `Child #${taskId} ${state}:\n${output}`);
        return { taskId, name: `Find where module ${taskId} loads options`, state, elapsed: 30000, output, cost };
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
