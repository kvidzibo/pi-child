import { readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import { getAgentDir, ModelSelectorComponent, type ExtensionCommandContext, type ExtensionContext, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readBar, type BarItem } from "./bar.ts";
import { editBar } from "./bar-editor.ts";
import { available, refresh } from "./catalog.ts";
import { cleanPrompt } from "./overview.ts";
import { assignment, type Events } from "./context.ts";

export interface Settings {
  bottomBar?: BarItem[];
  model?: string;
  thinking?: string;
  concurrency: number;
  launches: number;
  timeoutMinutes: number;
}

export const defaults: Settings = { concurrency: 3, launches: 8, timeoutMinutes: 10 };

// Node replaces delays above the signed 32-bit timer limit with a 1 ms delay.
const maxTimeoutMinutes = Math.floor(0x7fffffff / 60_000);

function validLimit(n: number, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(n) && n > 0 && n <= max;
}

export async function loadSettings(onInvalid?: (reason: string) => void): Promise<Settings> {
  try {
    const raw = JSON.parse(await readFile(join(getAgentDir(), "pi-child.json"), "utf8"));
    // Don't silently run unfiltered workers when upgrading from a custom launcher.
    if (raw?.launchArgsCommand !== undefined) {
      const reason = "Launch commands were removed. Check your preset in /pi-child before saving.";
      if (!onInvalid) throw new Error(reason);
      onInvalid(reason);
    }
    const bottomBar = readBar(raw?.bottomBar);
    return {
      ...(bottomBar && { bottomBar }),
      model: typeof raw?.model === "string" ? raw.model : undefined,
      thinking: typeof raw?.thinking === "string" ? raw.thinking : undefined,
      concurrency: validLimit(raw?.concurrency) ? raw.concurrency : defaults.concurrency,
      launches: validLimit(raw?.launches) ? raw.launches : defaults.launches,
      timeoutMinutes: validLimit(raw?.timeoutMinutes, maxTimeoutMinutes) ? raw.timeoutMinutes : defaults.timeoutMinutes,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...defaults };
    if (onInvalid && error instanceof SyntaxError) {
      onInvalid("Invalid pi-child.json.");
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

function childModel(ctx: ExtensionContext, id: string | undefined) {
  const model = available(ctx.modelRegistry).find(m => modelId(m) === id);
  const levels: string[] = model ? getSupportedThinkingLevels(model) : [];
  return { model, levels };
}

export type Configured = NonNullable<ReturnType<typeof configured>>;

export function configured(ctx: ExtensionContext, settings: Settings) {
  if (!settings.thinking) return;
  const { model, levels } = childModel(ctx, settings.model);
  if (!model || !levels.includes(settings.thinking)) return;
  // Snapshot the selected child's route at submission, before the task can queue.
  const { provider, api, baseUrl } = model;
  return { model: modelId(model), thinking: settings.thinking, provider, api, baseUrl,
    requiresProvider: ctx.modelRegistry.getRegisteredProviderIds().includes(provider) };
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

export async function menu(events: Events, ctx: ExtensionCommandContext, settings: Settings,
  change: (next: Settings) => void, activity: () => { state: string; name: string }[],
  signal = new AbortController().signal, repair = false,
  preview: (items?: BarItem[]) => void = () => {}) {
  const { ui } = ctx;
  const limits = [
    ["concurrency", "Max concurrent children"],
    ["launches", "Max launches per request"],
    ["timeoutMinutes", "Child timeout (minutes)", maxTimeoutMinutes],
  ] as const;
  let preset: string | undefined;
  async function contextPreset(edit: boolean) {
    try {
      preset = await assignment(events, ctx, edit);
    } catch (error) {
      ui.notify("Pi Context: " + (error as Error).message, "error");
    }
  }
  await contextPreset(false);
  while (!signal.aborted) {
    const choices = [
      "Model                      " + (settings.model ?? "Not set"),
      "Thinking                   " + (settings.thinking ?? "Not set"),
      ...limits.map(([key, label]) => label.padEnd(27) + settings[key]),
    ];
    const contextField = preset === undefined ? -1 : choices.push("Pi Context                 " + preset) - 1;
    const barField = choices.length;
    if (ctx.mode === "tui") choices.push("Bottom bar                 " + (settings.bottomBar ? "Custom" : "Default"));
    const tasksField = choices.length;
    const tasks = activity();
    if (tasks.length) choices.push("Tasks this request         " + tasks.length);
    const saveRepair = "Save repaired settings";
    const choice = await ui.select("Pi Child", repair ? [saveRepair, ...choices] : choices);
    if (!choice || signal.aborted) return;
    if (repair && choice === saveRepair) {
      await saveSettings(settings);
      if (signal.aborted) return;
      change(settings);
      repair = false;
      ui.notify("Pi Child settings saved.", "info");
      continue;
    }
    const field = choices.indexOf(choice);
    if (field === -1) return;
    if (field === contextField) {
      await contextPreset(true);
      continue;
    }
    if (field === tasksField) {
      const summaries = tasks.map(t => t.state + "  ·  " + cleanPrompt(t.name).replace(/\s+/g, " ").slice(0, 120));
      const selected = await ui.select("Tasks this request", summaries);
      if (selected) ui.notify(selected, "info");
      continue;
    }
    const next = { ...settings };
    if (field === 0 || field === 1) {
      if (field === 0) {
        const model = await selectModel(ctx, settings.model);
        if (!model) continue;
        next.model = model;
      }
      const { levels } = childModel(ctx, next.model);
      if (!levels.length) {
        ui.notify("Select an available child model first.", "warning");
        continue;
      }
      const level = await ui.select("Thinking  ·  " + next.model, levels);
      if (!level) continue;
      next.thinking = level;
    } else if (field === barField) {
      try {
        const layout = await editBar(ui, settings.bottomBar, preview, signal);
        if (!layout) continue;
        next.bottomBar = layout;
      } finally {
        if (!signal.aborted) preview(settings.bottomBar);
      }
    } else {
      const [key, label, max] = limits[field - 2];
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
    settings = next;
    change(next);
  }
}
