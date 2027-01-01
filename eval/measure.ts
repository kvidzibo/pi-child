import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { addPrice, UsageCounter, type Price } from "../src/usage.ts";
import { cases, suite } from "./cases.ts";

export interface Row {
  model: string; variant: "old" | "new"; case: string; rep: number;
  correct: boolean; seconds: number;
  launches: number; missed: boolean; needless: boolean;
  whileRunning: number; repeated: number; cutOff: number;
  cost: number; partialCost: boolean; damaged: boolean; childCost: number; contextGrowth: number;
}

const task = /pi-child\.cjs['"]?\s+run\s+(?:(?:--standard|--(?:cwd|model)\s+(?:'[^']*'|"[^"]*"|\S+)|--)\s+)*(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.)+/g;
const search = /(?:^|\n|;|&&|\|\|)\s*(?:git grep|rg|grep|find)\b(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\n;&|'"\\])*/g;

// Search commands only, not output filtered through grep or words in a task.
export function searches(command: string) {
  return command.replace(task, "").match(search)?.map(s => s.replace(/^[\s;&|]+/, "")) ?? [];
}

const words = (s: string) => new Set(s.match(/[A-Za-z_][\w-]{4,}/g) ?? []);

function commands(entries: SessionEntry[]) {
  return entries.flatMap(entry => entry.type !== "message" || entry.message.role !== "assistant" ? [] :
    entry.message.content.flatMap(block => {
      if (block.type !== "toolCall") return [];
      const { command, code, path } = block.arguments;
      const text = command ?? code ?? path;
      return typeof text === "string" ? [{ id: block.id, time: Date.parse(entry.timestamp), text }] : [];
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

// Either source can miss spending: stats after a cut-short final scan or a
// killed parent, transcripts after a failed start. Take the higher one. If each
// misses a different child, the total is a lower bound.
export function prices(parent: SessionEntry[], children: SessionEntry[][]) {
  const recorded: Price = {};
  for (const task of finished(parent)) addPrice(recorded, task);
  const scanned = transcriptPrice(children);
  const child = (scanned.cost ?? 0) > (recorded.cost ?? 0) ? scanned : recorded;
  if (recorded.partial || scanned.partial) child.partial = true;
  const total = transcriptPrice([parent]);
  if (child.cost !== undefined || child.partial) addPrice(total, child);
  return { child, total };
}

// Launching or waiting uses the extension's path without reading its source.
// Only where a command can start, maybe under "timeout": "node" can also be an argument, as in "grep node".
const cli = /(?<=(?:^|[\n;&|("'`])[ \t]*(?:timeout[ \t]+\d+[smh]?[ \t]+)?)node[ \t]+(?:\\?['"])?\/extension\/src\/pi-child\.cjs(?:\\?['"])?[ \t]+(?:run|wait|cancel|report)\b/g;

// The extension's own source includes later versions of some tasks' solutions.
export function peeked(files: SessionEntry[][]) {
  return files.flatMap(commands).some(({ text }) =>
    /(?<![\w.*-])(?:(?:\.\.)?\/)+extension\b|(?<![\w./-])extension\/(?:src|bin|index)\b/.test(text.replace(cli, "")));
}

// Whether a finished parent's transcript is whole, with the guidance under test.
export function intact(parent: SessionEntry[], children: SessionEntry[][], prompts = 1) {
  const messages = parent.flatMap(entry => entry.type === "message" ? [entry.message] : []);
  const last = messages.findLast(message => message.role === "assistant");
  return last?.role === "assistant" && last.stopReason === "stop" && replies(parent).length >= prompts && (!children.length || finished(parent).length > 0) &&
    messages.some(message => message.role === "system" && /pi-child\.cjs' run/.test(JSON.stringify(message)));
}

// The last finished reply to each prompt that got one.
export function replies(parent: SessionEntry[]) {
  const answers: string[] = [];
  let open = false;
  for (const entry of parent) {
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "user") open = true;
    if (message.role !== "assistant" || message.stopReason !== "stop") continue;
    const text = message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    if (open) answers.push(text);
    else if (answers.length) answers[answers.length - 1] = text;
    open = false;
  }
  return answers;
}

// A killed parent has no stats, but the CLI had already accepted its tasks.
function accepted(parent: SessionEntry[]) {
  const calls = new Set(commands(parent).filter(c => /(?:^|\n|;|&&)\s*node\s+\S*pi-child\.cjs['"]?\s+run\s/.test(c.text)).map(c => c.id));
  return new Set(parent.flatMap(entry => entry.type === "message" && entry.message.role === "toolResult" && calls.has(entry.message.toolCallId)
    ? JSON.stringify(entry.message.content).match(/Child #\d+ accepted/g) ?? [] : [])).size;
}

export function measure(name: string, parent: SessionEntry[], children: SessionEntry[][]) {
  const tasks = finished(parent);
  // A transcript without a reply still proves one launch.
  // A chat cut off after an earlier turn has stats for only part of its launches.
  const launches = Math.max(tasks.length, accepted(parent)) || Math.min(children.length, 1);
  const runs = children.filter(entries => entries.length).map(entries =>
    ({ start: Date.parse(entries[0].timestamp), end: Date.parse(entries.at(-1)!.timestamp) }));
  const started = Math.min(...runs.map(run => run.start));
  const childCommands = children.flatMap(commands);
  const later = commands(parent).filter(c => c.time >= started)
    .flatMap(c => searches(c.text).map(text => ({ ...c, text })));
  const inputs = parent.flatMap(entry => {
    if (entry.type !== "message" || entry.message.role !== "assistant" || !entry.message.usage) return [];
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
    const complete = !rows.some(row => row.model === model && row.damaged) && stats.every(s => s.sessions === 12) &&
      suite.every(name => group("old").filter(r => r.case === name).length === 2 && group("new").filter(r => r.case === name).length === 2);
    const failures = [
      current.correct < 11 && `only ${current.correct} of ${current.sessions} correct on the new guidance`,
      current.correct < old.correct && `correctness fell from ${old.correct} to ${current.correct}`,
      current.needless > 0 && `${current.needless} known-file edits used a child`,
    ].filter(reason => typeof reason === "string");
    return { model, stats, result: !complete ? "INCOMPLETE" : failures.length ? "FAIL: " + failures.join("; ") : "PASS" };
  });
}
