import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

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

const labels = {
  enabled: "Enabled",
  notifyParent: "Notify parent",
  retry: "Retry startup/model stalls",
  startupWarn: "Startup warning (seconds)",
  startupTimeout: "Startup timeout (seconds)",
  modelWarn: "Model warning (seconds)",
  modelRetry: "Model retry (seconds)",
  retryNotify: "Retry notification (seconds)",
  commandTimeout: "Default command timeout (seconds)",
  toolWarn: "Tool warning (seconds)",
  toolNotify: "Tool notification (seconds)",
  toolEscalate: "Tool escalation (seconds)",
  runtimeWarn: "Runtime warning (%)",
  runtimeNotify: "Runtime notification (%)",
  runtimeFinal: "Final runtime warning (%)",
} satisfies Record<keyof StallSettings, string>;
const groups = [
  ["enabled"], ["notifyParent"], ["retry"],
  ["startupWarn", "startupTimeout"],
  ["modelWarn", "modelRetry", "retryNotify"],
  ["commandTimeout"],
  ["toolWarn", "toolNotify", "toolEscalate"],
  ["runtimeWarn", "runtimeNotify", "runtimeFinal"],
] as const;
const keys = groups.flat();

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
    if (typeof n !== typeof defaultStalls[key]) return `Invalid value for ${labels[key]}.`;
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

export async function editStalls(ui: ExtensionUIContext, initial: StallSettings | undefined, signal: AbortSignal,
  save: (stalls: StallSettings | undefined) => Promise<boolean>) {
  let settings = initial ?? defaultStalls;
  while (!signal.aborted) {
    const rows = keys.map(key => {
      const value = settings[key];
      return labels[key].padEnd(35) + (value === true ? "On" : value || "Off");
    });
    const restore = "Restore defaults";
    const choice = await ui.select("Stall detection", [...rows, restore], { signal });
    if (!choice || signal.aborted) break;
    if (choice === restore) {
      if (!await save(undefined)) return false;
      settings = defaultStalls;
      continue;
    }
    const key = keys[rows.indexOf(choice)];
    if (!key) break;
    const current = settings[key];
    let value: boolean | number;
    if (typeof current === "boolean") value = !current;
    else {
      const hint = requiresPositive(key) ? " · positive" : " · 0 disables";
      const input = await ui.input(labels[key] + hint, String(current), { signal });
      if (signal.aborted) break;
      if (input === undefined) continue;
      value = /^\d+$/.test(input.trim()) ? Number(input) : NaN;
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
