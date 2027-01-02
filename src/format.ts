import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { Manager } from "./manager.ts";
import { validCost, type Price } from "./usage.ts";

export type Task = Manager["tasks"][number];
type Theme = ExtensionUIContext["theme"];

export const states = {
  running: ["accent", "●"], queued: ["warning", "○"],
  completed: ["success", "✓"], failed: ["error", "×"], cancelled: ["muted", "⊘"],
} as const;
export const separator = "  ·  ";
export const calls = ({ toolCalls = 0 }: Task) => `${toolCalls} tool call${toolCalls === 1 ? "" : "s"}`;
// Configured IDs are provider/model. Keep slashes within the model ID.
export const modelName = (model: string) => model.slice(model.indexOf("/") + 1);

export function cleanPrompt(text: string) {
  return stripTerminalSequences(text).replace(/\t/g, "    ").replace(/(?![\r\n])\p{Cc}/gu, "");
}

export function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function formatCost(theme: Theme, { cost, partial }: Price, partialIcon?: () => string) {
  if (!validCost(cost)) return "";
  return theme.fg("muted", "≈") + theme.fg("text", "$" + cost.toFixed(3)) +
    (partial ? " " + (partialIcon?.() ?? theme.fg("warning", "partial")) : "");
}

export function compactTokens(tokens: number) {
  return tokens < 1000 ? String(tokens) : Number((tokens / 1000).toFixed(1)) + "k";
}

export function formatSavings(theme: Theme, tokens: number, long = false, window?: number) {
  const color = tokens < 0 ? "warning" : "success";
  const count = Math.abs(tokens);
  // The short sign shows the change in parent context, so savings are negative.
  if (!long) return theme.fg(color, (tokens > 0 ? "-" : tokens < 0 ? "+" : "") + compactTokens(count));
  const percent = window && window > 0 ? ` (${(100 * count / window).toFixed(1)}%)` : "";
  return theme.fg(color, `≈${compactTokens(count)} parent tokens ${tokens < 0 ? "extra" : "saved"}${percent}`);
}

// The first line of an error. Providers often wrap the useful sentence in JSON,
// sometimes more than once.
export function failure(error: string): string {
  const text = cleanPrompt(error).trim();
  const [line] = text.split(/[\r\n]/, 1);
  const start = line.indexOf("{");
  const message = start >= 0 && /"message"\s*:\s*("(?:[^"\\]|\\.)+")/.exec(text.slice(start))?.[1];
  if (!message) return line;
  try {
    return failure(text.slice(0, start) + JSON.parse(message));
  } catch {
    return line;
  }
}

export function sentences(text: string) {
  return cleanPrompt(text).split(/(?<=[.!?])\s+|[\r\n]+/u).map(s => s.trim()).filter(Boolean);
}

// Prompts never change, but the list asks for every one of them on each redraw.
const split = new WeakMap<Task, string[]>();
function taskSentences(task: Task) {
  let list = split.get(task);
  if (!list) split.set(task, list = sentences(task.name));
  return list;
}

// Parents often open every prompt with the same rules. Find the first sentence
// that no other child in the list has.
export function leads(tasks: Task[]) {
  const seen = new Map<string, number>();
  for (const task of tasks) {
    for (const sentence of new Set(taskSentences(task))) seen.set(sentence, (seen.get(sentence) ?? 0) + 1);
  }
  return (task: Task) => {
    const list = taskSentences(task);
    const own = list.findIndex(sentence => seen.get(sentence) === 1);
    return own > 0 ? "… " + list[own] : list[0] ?? "";
  };
}
