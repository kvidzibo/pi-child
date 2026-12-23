import { readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import { BorderedLoader, getAgentDir, ModelSelectorComponent, type ExtensionContext, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { available, refresh } from "./catalog.ts";
import { cleanPrompt } from "./overview.ts";
import { launchOptions } from "./launch.ts";

export interface Settings {
  model?: string;
  thinking?: string;
  launchArgsCommand?: string[];
  concurrency: number;
  launches: number;
  timeoutMinutes: number;
}

export type Configured = Settings & { model: string; thinking: string };
export const defaults: Settings = { concurrency: 3, launches: 8, timeoutMinutes: 10 };

// Node replaces delays above the signed 32-bit timer limit with a 1 ms delay.
const maxTimeoutMinutes = Math.floor(0x7fffffff / 60_000);

function validLimit(n: number, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(n) && n > 0 && n <= max;
}

function launchCommand(value: unknown): string[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || !value.length ||
    !value.every(v => typeof v === "string" && !v.includes("\0")) || !value[0].trim()) {
    throw new Error("launchArgsCommand must be an array with an executable and optional string arguments.");
  }
  return value;
}

export async function loadSettings(onInvalid?: () => void): Promise<Settings> {
  try {
    const raw = JSON.parse(await readFile(join(getAgentDir(), "pi-child.json"), "utf8"));
    let launchArgsCommand;
    try {
      launchArgsCommand = launchCommand(raw?.launchArgsCommand);
    } catch (error) {
      if (!onInvalid) throw error;
      onInvalid();
    }
    return {
      launchArgsCommand,
      model: typeof raw?.model === "string" ? raw.model : undefined,
      thinking: typeof raw?.thinking === "string" ? raw.thinking : undefined,
      concurrency: validLimit(raw?.concurrency) ? raw.concurrency : defaults.concurrency,
      launches: validLimit(raw?.launches) ? raw.launches : defaults.launches,
      timeoutMinutes: validLimit(raw?.timeoutMinutes, maxTimeoutMinutes) ? raw.timeoutMinutes : defaults.timeoutMinutes,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...defaults };
    if (onInvalid && error instanceof SyntaxError) {
      onInvalid();
      return { ...defaults };
    }
    throw error;
  }
}

async function saveSettings(settings: Settings) {
  const file = join(getAgentDir(), "pi-child.json");
  const temp = file + "." + randomUUID();
  await writeFile(temp, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
  await rename(temp, file);
}

type Model = NonNullable<ExtensionContext["model"]>;

function modelId(model: Model) {
  return model.provider + "/" + model.id;
}

function thinkingLevels(ctx: ExtensionContext, id: string | undefined): string[] {
  const model = available(ctx.modelRegistry).find(m => modelId(m) === id);
  return model ? getSupportedThinkingLevels(model) : [];
}

export function configured(ctx: ExtensionContext, settings: Settings): settings is Configured {
  return !!settings.thinking && thinkingLevels(ctx, settings.model).includes(settings.thinking);
}

async function selectModel(ctx: ExtensionContext, saved: string | undefined) {
  const { modelRegistry: registry, ui } = ctx;
  const models = available(registry);
  const child = models.find(m => modelId(m) === saved);
  const current = child ?? ctx.model;
  if (ctx.mode !== "tui") {
    const ids = models.map(modelId);
    if (!ids.length) {
      ui.notify("No available models. Configure a provider in Pi first.", "warning");
      return;
    }
    const index = current ? ids.indexOf(modelId(current)) : -1;
    if (index > 0) ids.unshift(...ids.splice(index, 1));
    return ui.select("Child model", ids);
  }

  // Pi's selector takes a ModelRuntime, but extensions only receive its public registry facade.
  const catalog: Pick<ModelRuntime, "getAvailableSnapshot" | "getModel" | "getError" | "refresh"> = {
    getAvailableSnapshot: () => available(registry),
    getModel: (provider, id) => registry.find(provider, id),
    getError: () => registry.getError(),
    refresh: () => refresh(registry),
  };
  ui.setWidget("pi-child-model", ["Pi Child · Choose a thinking level next to save the child default."]);
  try {
    return await ui.custom<string | undefined>((tui, _theme, _keys, done) => {
      const select = (model: Model) => done(modelId(model));
      return new ModelSelectorComponent(tui, current, catalog as ModelRuntime, ctx.scopedModels,
        select, () => done(undefined), undefined, select, child);
    }, { blocked: { kind: "question", message: "Child model" } });
  } finally {
    ui.setWidget("pi-child-model", undefined);
  }
}

async function testLaunchCommand(ctx: ExtensionContext, next: Configured, signal: AbortSignal) {
  const test = async (signal: AbortSignal) => {
    try {
      await launchOptions(next, ctx.cwd, signal);
      return !signal.aborted;
    } catch (error) {
      if (!signal.aborted) ctx.ui.notify("Not saved. " + (error as Error).message, "error");
      return false;
    }
  };
  if (ctx.mode !== "tui") return test(signal);
  return ctx.ui.custom<boolean>((tui, theme, _keys, done) => {
    const loader = new BorderedLoader(tui, theme, "Testing launch command…");
    void test(AbortSignal.any([signal, loader.signal])).then(done);
    return loader;
  });
}

async function editLaunchCommand(ctx: ExtensionContext, next: Settings, signal: AbortSignal) {
  const { ui } = ctx;
  if (!configured(ctx, next)) {
    ui.notify("Select an available model and thinking level before testing a launch command.", "warning");
    if (!next.launchArgsCommand || !await ui.confirm("Clear launch command?", "Restore normal Pi discovery?")) return false;
    next.launchArgsCommand = undefined;
    return true;
  }
  let draft = JSON.stringify(next.launchArgsCommand) ?? "";
  while (!signal.aborted) {
    const value = await ui.editor('Launch command · Enter to test · JSON ["executable", …] · blank clears', draft);
    if (value === undefined) return false;
    draft = value;
    try {
      next.launchArgsCommand = launchCommand(value.trim() ? JSON.parse(value) : undefined);
    } catch (error) {
      ui.notify(error instanceof SyntaxError ? "Enter a JSON array, not a shell command." : (error as Error).message, "warning");
      continue;
    }
    if (!next.launchArgsCommand || await testLaunchCommand(ctx, next, signal)) return true;
  }
  return false;
}

export async function menu(ctx: ExtensionContext, settings: Settings, enabled: boolean,
  change: (next: Settings, enable: boolean) => void, activity: () => { state: string; name: string }[],
  signal = new AbortController().signal, repair = false) {
  const { ui } = ctx;
  const limits = [
    ["concurrency", "Max concurrent children"],
    ["launches", "Max launches per request"],
    ["timeoutMinutes", "Child timeout (minutes)", maxTimeoutMinutes],
  ] as const;
  const launchField = 3 + limits.length;
  while (!signal.aborted) {
    const choices = [
      repair ? "Save repaired settings" : enabled ? "Disable for this session" : "Enable for this session",
      "Model                      " + (settings.model ?? "Not set"),
      "Thinking                   " + (settings.thinking ?? "Not set"),
      ...limits.map(([key, label]) => label.padEnd(27) + settings[key]),
      "Launch command             " + (settings.launchArgsCommand ? "Configured" : "Not set"),
    ];
    const tasks = activity();
    if (tasks.length) choices.push("Tasks this request         " + tasks.length);
    const choice = await ui.select("Pi Child  ·  " + (enabled ? "On" : "Off"), choices);
    if (!choice || signal.aborted) return;
    const field = choices.indexOf(choice);
    if (field === -1) return;
    if (field === 0 && repair) {
      await saveSettings(settings);
      if (signal.aborted) return;
      change(settings, false);
      repair = false;
      ui.notify("Pi Child settings saved.", "info");
      continue;
    }
    if (field === 0) {
      if (!enabled && !configured(ctx, settings)) {
        ui.notify("Select an available model and thinking level first.", "warning");
        continue;
      }
      change(settings, !enabled);
      return;
    }
    if (field === launchField + 1) {
      const summaries = tasks.map(t => t.state + "  ·  " + cleanPrompt(t.name).replace(/\s+/g, " ").slice(0, 120));
      const selected = await ui.select("Tasks this request", summaries);
      if (selected) ui.notify(selected, "info");
      continue;
    }
    const next = { ...settings };
    if (field === 1 || field === 2) {
      if (field === 1) {
        const model = await selectModel(ctx, settings.model);
        if (!model) continue;
        next.model = model;
      }
      const levels = thinkingLevels(ctx, next.model);
      if (!levels.length) {
        ui.notify("Select an available child model first.", "warning");
        continue;
      }
      const level = await ui.select("Thinking  ·  " + next.model, levels);
      if (!level) continue;
      next.thinking = level;
    } else if (field === launchField) {
      if (!await editLaunchCommand(ctx, next, signal)) continue;
    } else {
      const [key, label, max] = limits[field - 3];
      const value = await ui.input(label, String(settings[key]));
      if (value === undefined) continue;
      if (!/^\d+$/.test(value.trim()) || !validLimit(Number(value), max)) {
        ui.notify(max ? `Enter a whole number from 1 to ${max}.` : "Enter a positive whole number.", "warning");
        continue;
      }
      next[key] = Number(value);
    }
    if (signal.aborted) return;
    if (repair) {
      settings = next;
      continue;
    }
    await saveSettings(next);
    if (signal.aborted) return;
    if (field === launchField && next.launchArgsCommand) ui.notify("Launch command tested and saved.", "info");
    settings = next;
    change(next, enabled);
  }
}
