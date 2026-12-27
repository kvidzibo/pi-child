import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { addPrice, UsageCounter, type Price } from "../src/usage.ts";
import { cases } from "./cases.ts";

export interface Row {
  model: string; variant: "old" | "new"; case: string; rep: number;
  correct: boolean; seconds: number;
  launches: number; missed: boolean; needless: boolean;
  whileRunning: number; repeated: number; cutOff: number;
  cost: number; partialCost: boolean; childCost: number; contextGrowth: number;
}

const task = /pi-child\.cjs['"]?\s+run\s+(?:--standard\s+)?(?:--cwd\s+\S+\s+)?(?:'(?:[^']|'\\'')*'|"(?:\\.|[^"\\])*")/g;
const search = /(?:^|\n|;|&&|\|\|)\s*(?:git grep|rg|grep|find)\b[^\n;&|]*/g;

// Search commands only, not output filtered through grep or words in a task.
export function searches(command: string) {
  return command.replace(task, "").match(search)?.map(s => s.replace(/^[\s;&|]+/, "")) ?? [];
}

const words = (s: string) => new Set(s.match(/[A-Za-z_][\w-]{4,}/g) ?? []);

function commands(entries: SessionEntry[]) {
  return entries.flatMap(entry => entry.type !== "message" || entry.message.role !== "assistant" ? [] :
    entry.message.content.flatMap(block => {
      if (block.type !== "toolCall") return [];
      const { command, code } = block.arguments;
      const text = command ?? code;
      return typeof text === "string" ? [{ time: Date.parse(entry.timestamp), text }] : [];
    }));
}

// Each entry holds only the children finished since the previous one.
function finished(parent: SessionEntry[]) {
  return parent.flatMap(entry => entry.type === "custom" && entry.customType === "pi-child-stats"
    ? (entry.data as { tasks: (Price & { output?: string })[] }).tasks : []);
}

function transcriptPrice(files: SessionEntry[][]) {
  const counter = new UsageCounter();
  files.flat().forEach(entry => counter.add(entry));
  return counter.price;
}

// Stats include retries and costs missing from transcripts. A killed parent
// has no stats, but its children left transcripts.
export function prices(parent: SessionEntry[], children: SessionEntry[][]) {
  const tasks = finished(parent);
  const child: Price = tasks.length ? {} : transcriptPrice(children);
  for (const task of tasks) addPrice(child, task);
  const total = transcriptPrice([parent]);
  if (tasks.length || children.length) addPrice(total, child);
  return { child, total };
}

// The extension's own source includes later versions of some tasks' solutions.
export function peeked(files: SessionEntry[][]) {
  return files.flat().some(entry => entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult") &&
    /(?<![\w.*-])\/extension\b/.test(JSON.stringify(entry.message.content)));
}

export function measure(name: string, parent: SessionEntry[], children: SessionEntry[][]) {
  const tasks = finished(parent);
  // Without stats, count tasks rather than transcripts: a retry repeats its prompt.
  const launches = tasks.length || new Set(children.map((entries, i) => {
    const prompt = entries.find(entry => entry.type === "message" && entry.message.role === "user");
    return prompt?.type === "message" && prompt.message.role === "user" ? JSON.stringify(prompt.message.content) : i;
  })).size;
  const runs = children.map(entries => {
    const times = entries.map(entry => Date.parse(entry.timestamp));
    return { start: Math.min(...times), end: Math.max(...times) };
  });
  const started = Math.min(...runs.map(run => run.start));
  const childCommands = children.flatMap(commands);
  const later = commands(parent).filter(c => c.time >= started)
    .flatMap(c => searches(c.text).map(text => ({ ...c, text })));
  const inputs = parent.flatMap(entry => {
    if (entry.type !== "message" || entry.message.role !== "assistant") return [];
    const { input, cacheRead, cacheWrite } = entry.message.usage;
    return input + cacheRead + cacheWrite || [];
  });
  const { child, total } = prices(parent, children);
  return {
    launches,
    missed: cases[name].launch === "expected" && !launches,
    needless: cases[name].launch === "unwanted" && launches > 0,
    whileRunning: later.filter(c => runs.some(run => c.time >= run.start && c.time <= run.end)).length,
    // At least half of its terms were already in a child's searches.
    repeated: later.filter(({ time, text }) => {
      const seen = words(childCommands.filter(c => c.time < time).flatMap(c => searches(c.text)).join("\n"));
      const terms = [...words(text)];
      return terms.length && terms.filter(term => seen.has(term)).length * 2 >= terms.length;
    }).length,
    cutOff: tasks.filter(t => t.output?.includes("[Child output truncated]")).length,
    cost: total.cost ?? 0,
    partialCost: !!total.partial,
    childCost: child.cost ?? 0,
    contextGrowth: inputs.length ? inputs.at(-1)! - inputs[0] : 0,
  };
}

const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
};

export function summarize(rows: Row[]) {
  const sum = (group: Row[], key: keyof Row) => group.reduce((total, row) => total + Number(row[key]), 0);
  return [...new Set(rows.map(row => row.model))].map(model => {
    const group = (variant: string) => rows.filter(row => row.model === model && row.variant === variant);
    const stats = (["old", "new"] as const).map(variant => {
      const g = group(variant);
      return { variant, sessions: g.length, correct: sum(g, "correct"), missed: sum(g, "missed"), needless: sum(g, "needless"),
        whileRunning: sum(g, "whileRunning"), repeated: sum(g, "repeated"), cutOff: sum(g, "cutOff"),
        cost: +sum(g, "cost").toFixed(2), medianGrowth: g.length ? median(g.map(r => r.contextGrowth)) : 0,
        medianSeconds: g.length ? Math.round(median(g.map(r => r.seconds))) : 0 };
    });
    const [old, current] = stats;
    // The pass rule is defined for the full suite: six cases, twice each.
    const complete = stats.every(s => s.sessions === 12) &&
      Object.keys(cases).every(name => group("old").filter(r => r.case === name).length === 2 && group("new").filter(r => r.case === name).length === 2);
    const failures = [
      current.correct < 11 && `only ${current.correct} of ${current.sessions} correct on the new guidance`,
      current.correct < old.correct && `correctness fell from ${old.correct} to ${current.correct}`,
      current.needless > 0 && `${current.needless} known-file edits used a child`,
    ].filter(reason => typeof reason === "string");
    return { model, stats, result: !complete ? "INCOMPLETE" : failures.length ? "FAIL: " + failures.join("; ") : "PASS" };
  });
}
