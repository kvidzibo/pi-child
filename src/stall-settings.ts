import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { inputNumber, selectRow, type SettingRow } from "./settings-menu.ts";

export interface StallSettings {
  enabled: boolean;
  notifyParent: boolean;
  retry: boolean;
  startupWarn: number;
  startupTimeout: number;
  modelWarn: number;
  modelRetry: number;
  retryNotify: number;
  commandTimeout: number;
  toolWarn: number;
  toolNotify: number;
  toolEscalate: number;
  runtimeWarn: number;
  runtimeNotify: number;
  runtimeFinal: number;
}

export const defaultStalls: StallSettings = {
  enabled: true, notifyParent: true, retry: true,
  startupWarn: 30, startupTimeout: 60,
  modelWarn: 60, modelRetry: 120, retryNotify: 60,
  commandTimeout: 60,
  toolWarn: 60, toolNotify: 180, toolEscalate: 300,
  runtimeWarn: 50, runtimeNotify: 80, runtimeFinal: 90,
};

const rows = {
  enabled: ["Enabled", "Warn about slow children, tell the parent and retry. Off stops all three; the child timeout still applies."],
  notifyParent: ["Notify parent", "Tell the parent agent when a child is slow. Warnings on your screen don't depend on this."],
  retry: ["Retry stalled children", "Retry a stalled startup or model turn once, only before the child's first tool call."],
  startupWarn: ["Startup warning", "Show a warning when a child takes this long to start its first model turn."],
  startupTimeout: ["Startup timeout", "Stop a child that takes this long to start. Retry it once if that is safe, otherwise it fails."],
  modelWarn: ["Model warning", "Show a warning when a model turn takes this long."],
  modelRetry: ["Model retry", "Retry a model turn that takes this long, once and if that is safe. Otherwise tell the parent."],
  retryNotify: ["Retry notification", "Tell the parent when a retried model turn takes this long."],
  commandTimeout: ["Default command timeout", "Stop a child's shell command after this long, unless the child sets its own timeout."],
  toolWarn: ["Tool warning", "Show a warning when a tool call takes this long."],
  toolNotify: ["Tool notification", "Tell the parent when a tool call takes this long. The tool keeps running."],
  toolEscalate: ["Tool escalation", "Tell the parent again when a tool call takes this long. The tool keeps running."],
  runtimeWarn: ["Runtime warning", "Show a warning when this much of the child timeout has passed."],
  runtimeNotify: ["Runtime notification", "Tell the parent when this much of the child timeout has passed."],
  runtimeFinal: ["Final runtime warning", "Tell the parent one last time when this much of the child timeout has passed."],
} satisfies Record<keyof StallSettings, [label: string, hint: string]>;
const groups = [
  ["enabled"], ["notifyParent"], ["retry"],
  ["startupWarn", "startupTimeout"],
  ["modelWarn", "modelRetry", "retryNotify"],
  ["commandTimeout"],
  ["toolWarn", "toolNotify", "toolEscalate"],
  ["runtimeWarn", "runtimeNotify", "runtimeFinal"],
] as const;
const keys = groups.flat();
const spaced = new Set<keyof StallSettings>(["startupWarn", "modelWarn", "commandTimeout", "toolWarn", "runtimeWarn"]);

function requiresPositive(key: keyof StallSettings) {
  return key === "startupTimeout" || key === "modelRetry";
}

function ascending(...values: number[]) {
  const active = values.filter(n => n !== 0);
  return active.every((n, i) => !i || n > active[i - 1]);
}

function problem(s: StallSettings) {
  for (const key of keys) {
    const n = s[key];
    if (typeof n !== typeof defaultStalls[key]) return `Invalid value for ${rows[key][0]}.`;
    if (typeof n === "boolean") continue;
    const min = requiresPositive(key) ? 1 : 0;
    const max = key.startsWith("runtime") ? 99 : Math.floor(0x7fffffff / 1000);
    if (!Number.isSafeInteger(n) || n < min || n > max) return `Enter a whole number from ${min} to ${max}.`;
  }
  if (s.startupWarn >= s.startupTimeout) return "Startup warning must be earlier than startup timeout.";
  if (s.modelWarn >= s.modelRetry || s.retryNotify >= s.modelRetry) {
    return "Model warning and retry notification must each be earlier than model retry.";
  }
  if (!ascending(s.toolWarn, s.toolNotify, s.toolEscalate)) {
    return "Enabled tool thresholds must increase: warning, notification, escalation.";
  }
  if (!ascending(s.runtimeWarn, s.runtimeNotify, s.runtimeFinal)) {
    return "Enabled runtime thresholds must increase: warning, notification, final warning.";
  }
}

export function readStalls(raw: unknown): StallSettings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  // Validate dependent thresholds together. A bad threshold must not re-enable
  // detection, notifications or retries that the user explicitly disabled.
  const input = { ...raw } as Record<string, unknown>;
  // Partial configs saved before the escalation default dropped from 600s may
  // set later thresholds. Keep their old escalation instead of rejecting them.
  if (!Object.hasOwn(input, "toolEscalate") &&
      [input.toolWarn, input.toolNotify].some(n => Number(n) >= defaultStalls.toolEscalate)) input.toolEscalate = 600;
  let settings: StallSettings | undefined;
  for (const group of groups) {
    const fields = group.filter(key => Object.hasOwn(input, key));
    if (!fields.length) continue;
    const patch = Object.fromEntries(fields.map(key => [key, input[key]]));
    const next: StallSettings = { ...(settings ?? defaultStalls), ...patch };
    if (!problem(next)) settings = next;
  }
  return settings;
}

export async function editStalls(ctx: ExtensionContext, initial: StallSettings | undefined, signal: AbortSignal,
  save: (stalls: StallSettings | undefined) => Promise<boolean>) {
  const { ui } = ctx;
  let settings = initial ?? defaultStalls;
  let start = 0;
  while (!signal.aborted) {
    const menu = keys.map((key): SettingRow => {
      const [label, hint] = rows[key];
      const value = settings[key];
      const shown = value === true ? "On" : value ? value + (key.startsWith("runtime") ? "%" : " s") : "Off";
      const disable = typeof value === "number" && !requiresPositive(key) ? " 0 turns it off." : "";
      return { label, value: shown, hint: hint + disable, action: typeof value === "boolean" ? "switch" : "edit", gap: spaced.has(key) };
    });
    menu.push({ label: "Restore defaults", value: "", hint: "Reset every row on this screen.", action: "select", gap: true });
    const index = await selectRow(ctx, menu, signal, { title: "Stall detection", start, exit: "back" });
    if (index === undefined || signal.aborted) break;
    start = index;
    const key = keys[index];
    if (!key) {
      if (!await save(undefined)) return false;
      settings = defaultStalls;
      continue;
    }
    const current = settings[key];
    let value: boolean | number;
    if (typeof current === "boolean") value = !current;
    else {
      const unit = key.startsWith("runtime") ? " (%)" : " (seconds)";
      const input = await inputNumber(ui, rows[key][0] + unit, current, signal, requiresPositive(key) ? "" : "0 turns it off");
      if (signal.aborted) break;
      if (input === undefined) continue;
      value = /^\d+$/.test(input) ? Number(input) : NaN;
    }
    const next = { ...settings, [key]: value };
    const error = problem(next);
    if (error) {
      ui.notify(error, "warning");
      continue;
    }
    if (!await save(next)) return false;
    settings = next;
  }
  return true;
}
