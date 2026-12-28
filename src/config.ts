import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import lockfile from "proper-lockfile";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import { getAgentDir, ModelSelectorComponent, type ExtensionCommandContext, type ExtensionContext, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readBar, type BarItem } from "./bar.ts";
import { defaultView, readView, type View } from "./view.ts";
import { editBar } from "./bar-editor.ts";
import { available, refresh } from "./catalog.ts";
import { cleanPrompt, duration, editView } from "./overview.ts";
import { selectSetting, type SettingRow } from "./settings-menu.ts";
import { tierLabel, type Tier, type Manager } from "./manager.ts";
import { defaultStalls, editStalls, readStalls, type StallSettings } from "./stall-settings.ts";
import type { Activity } from "./stalls.ts";
import { presets, type Events } from "./context.ts";

interface Profile {
  model: string;
  thinking: string;
  contextPreset?: string;
}

export interface Settings extends Partial<Profile> {
  agentInterface: "cli" | "tools";
  light?: Profile;
  bottomBar?: BarItem[];
  view?: View;
  stalls?: StallSettings;
  concurrency: number;
  launches: number;
  timeoutMinutes: number;
}

const interfaces = { cli: "CLI", tools: "Direct tools" };
export const defaults: Settings = { agentInterface: "cli", concurrency: 3, launches: 8, timeoutMinutes: 10 };

// Node replaces delays above the signed 32-bit timer limit with a 1 ms delay.
const maxTimeoutMinutes = Math.floor(0x7fffffff / 60_000);

function validLimit(n: unknown, max = Number.MAX_SAFE_INTEGER): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= max;
}

async function readSource(file: string) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function validName(name: unknown): name is string {
  return typeof name === "string" && !!name.trim() && !/[\x00-\x1f\x7f-\x9f]/.test(name);
}

function parseSettings(source: string | undefined) {
  let raw: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(source ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed;
  } catch {
    // Malformed JSON and non-object documents both require explicit repair.
  }
  let repair = raw ? undefined : "Invalid pi-child.json.";
  // Don't silently run unfiltered workers when upgrading from a custom launcher.
  if (raw?.launchArgsCommand !== undefined) {
    repair = "Launch commands were removed. Check your preset in /pi-child before saving.";
  }
  const contextPreset = validName(raw?.contextPreset) ? raw.contextPreset : undefined;
  if (raw?.contextPreset !== undefined && !contextPreset) repair ??= "Invalid Pi Context preset.";
  const light = raw?.light as Settings["light"];
  const validLight = validName(light?.model) && validName(light?.thinking) &&
    (light.contextPreset === undefined || validName(light.contextPreset));
  if (light !== undefined && !validLight) repair ??= "Invalid Light child settings.";
  const bottomBar = readBar(raw?.bottomBar);
  const view = readView(raw?.view);
  const stalls = readStalls(raw?.stalls);
  const settings: Settings = {
    agentInterface: raw?.agentInterface === "tools" ? "tools" : defaults.agentInterface,
    ...(bottomBar && { bottomBar }),
    ...(view && { view }),
    ...(stalls && { stalls }),
    contextPreset,
    light: validLight ? light : undefined,
    model: typeof raw?.model === "string" ? raw.model : undefined,
    thinking: typeof raw?.thinking === "string" ? raw.thinking : undefined,
    concurrency: validLimit(raw?.concurrency) ? raw.concurrency : defaults.concurrency,
    launches: validLimit(raw?.launches) ? raw.launches : defaults.launches,
    timeoutMinutes: validLimit(raw?.timeoutMinutes, maxTimeoutMinutes) ? raw.timeoutMinutes : defaults.timeoutMinutes,
  };
  return { source, raw, settings, repair };
}

// Scope is a shared editing preference, not part of the worker configuration.
// Keep overrides separate even when editing saved settings in the same menu.
export class SessionSettings {
  sessionOnly = false;
  overrides: Partial<Settings> = {};
  // Launch choices wait for readable saved settings, and stay pending while invalid.
  launchPending = false;

  effective(saved: Settings): Settings {
    return { ...saved, ...this.overrides };
  }

  applyLaunch(saved: Settings): Settings {
    if (this.launchPending) {
      this.overrides = { ...launchOverrides(saved), ...this.overrides };
      this.launchPending = false;
    }
    return this.effective(saved);
  }
}

export async function loadSettings(session = new SessionSettings()): Promise<Settings> {
  const { settings, repair, raw } = parseSettings(await readSource(join(getAgentDir(), "pi-child.json")));
  if (repair) throw new Error(repair);
  session.sessionOnly = raw?.settingsScope === "session";
  return session.effective(settings);
}

// A launcher can choose child models for one Pi process. The choices act as
// session overrides, so /pi-child shows them and saved settings stay unchanged.
export function launchOverrides(saved: Settings, source = process.env.PI_CHILD_LAUNCH): Partial<Settings> {
  if (!source) return {};
  let launch: unknown;
  try {
    launch = JSON.parse(source);
  } catch {
    // Reported below with other invalid values.
  }
  const invalid = "Invalid PI_CHILD_LAUNCH.";
  const pick = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(invalid);
    const from = value as Record<string, unknown>;
    const picked: Partial<Pick<Profile, "model" | "thinking">> = {};
    for (const key of ["model", "thinking"] as const) {
      const value = from[key];
      if (value === undefined) continue;
      if (!validName(value)) throw new Error(invalid);
      picked[key] = value;
    }
    return picked;
  };
  const overrides: Partial<Settings> = pick(launch);
  const { light = {} } = launch as { light?: unknown };
  const picked = pick(light);
  if (Object.keys(picked).length) {
    const { model, thinking, ...rest } = { ...saved.light, ...picked };
    if (!model || !thinking) throw new Error("Choose both a model and a thinking level for Light, or set up Light in /pi-child.");
    overrides.light = { model, thinking, ...rest };
  }
  return overrides;
}

// The overview can stay open across many requests. Compare against the view
// the user actually edited, but merge unrelated changes from other sessions.
export async function saveView(base: View, view: View, signal: AbortSignal, session?: SessionSettings): Promise<boolean> {
  // F3 edits the live view. Never promote an existing local view to the file.
  if (session && (session.sessionOnly || session.overrides.view)) {
    if (signal.aborted) return false;
    session.overrides.view = view;
    return true;
  }
  const file = join(getAgentDir(), "pi-child.json");
  const current = parseSettings(await readSource(file));
  if (signal.aborted || current.repair || current.source === undefined ||
      !isDeepStrictEqual(current.settings.view ?? defaultView, base)) return false;
  return !!await saveSettings(file, current, { view }, signal);
}

type Edit = Partial<Settings> | { settingsScope: "session" | "global" };

async function saveSettings(file: string, base: ReturnType<typeof parseSettings>, patch: Edit, signal: AbortSignal) {
  // Serialize Pi Child writers, but never hold the lock across a dialog.
  const release = await lockfile.lock(file, { realpath: false, retries: { retries: 5, minTimeout: 20 } });
  const temp = file + "." + randomUUID();
  try {
    const current = parseSettings(await readSource(file));
    if (base.source !== current.source) {
      // Repair authorizes replacing only the exact file the user reviewed.
      if (base.repair || current.repair || current.source === undefined) return;
      if (!("settingsScope" in patch)) {
        const fields = Object.keys(patch) as (keyof Settings)[];
        if (fields.some(key => !isDeepStrictEqual(base.settings[key], current.settings[key]))) return;
      }
    }
    const raw = "settingsScope" in patch ? { ...current.raw, ...patch }
      : { ...current.settings, ...current.raw, agentInterface: current.settings.agentInterface, ...patch, launchArgsCommand: undefined };
    const source = JSON.stringify(raw, null, 2) + "\n";
    await writeFile(temp, source, { mode: 0o600 });
    // An external editor need not honor our lock.
    if (await readSource(file) !== current.source || signal.aborted) return;
    await rename(temp, file);
    return parseSettings(source);
  } finally {
    await release();
    await rm(temp, { force: true });
  }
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

export function configured(ctx: ExtensionContext, settings: Partial<Profile>) {
  if (!settings.thinking) return;
  const { model, levels } = childModel(ctx, settings.model);
  if (!model || !levels.includes(settings.thinking)) return;
  // Snapshot the selected child's route at submission, before the task can queue.
  const { provider, api, baseUrl } = model;
  return { model: modelId(model), thinking: settings.thinking, provider, api, baseUrl,
    ...(settings.contextPreset && { contextPreset: settings.contextPreset }),
    requiresProvider: ctx.modelRegistry.getRegisteredProviderIds().includes(provider) };
}

async function selectModel(ctx: ExtensionContext, saved: string | undefined, light: boolean) {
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
  ui.setWidget("pi-child-model", [light
    ? "Pi Child · Choose a thinking level next to make Light the default."
    : "Pi Child · Choose a thinking level next to set the Standard child model."]);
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

interface TaskSummary {
  tier?: Tier;
  state: string;
  name: string;
  activity?: Activity;
}

function taskSummary({ tier, state, name, activity }: TaskSummary) {
  const parts = tier ? [tierLabel[tier], state] : [state];
  if (activity) {
    const { label, since, warning, timeoutMinutes } = activity;
    const phase = `${label} ${duration(performance.now() - since)}`;
    parts.push(warning ? `⚠ ${phase} (${timeoutMinutes}m timeout)` : phase);
  }
  parts.push(cleanPrompt(name).replace(/\s+/g, " ").slice(0, 120));
  return parts.join("  ·  ");
}

export async function menu(events: Events, ctx: ExtensionCommandContext,
  change: (next: Settings) => void, activity: () => TaskSummary[],
  signal = new AbortController().signal, preview: (items?: BarItem[]) => void = () => {},
  history: () => Manager["allTasks"] = () => [], session = new SessionSettings()) {
  const { ui } = ctx;
  const file = join(getAgentDir(), "pi-child.json");
  let base = parseSettings(await readSource(file));
  session.sessionOnly = base.raw?.settingsScope === "session";
  let settings = base.settings;
  if (base.repair) {
    ui.notify(base.repair + " Review the settings and choose Save repaired settings to replace pi-child.json.", "warning");
  }
  async function save(patch: Edit) {
    const saved = await saveSettings(file, base, patch, signal);
    if (signal.aborted) return false;
    if (!saved) {
      ui.notify("pi-child.json changed while editing. Reopen /pi-child to review the new settings.", "warning");
      return false;
    }
    base = saved;
    return true;
  }
  async function apply(patch: Partial<Settings>) {
    if (signal.aborted) return false;
    if (base.repair) {
      settings = { ...settings, ...patch };
      return true;
    }
    if (session.sessionOnly) {
      // An explicit choice stays local even if it matches today's saved value.
      Object.assign(session.overrides, patch);
    } else {
      if (!await save(patch)) return false;
      for (const key of Object.keys(patch) as (keyof Settings)[]) delete session.overrides[key];
    }
    change(session.effective(base.settings));
    return true;
  }
  type Field = keyof Settings | "scope" | "repair" | "tasks" | "lightThinking" | "lightPreset" | "disableLight";
  type Row = SettingRow & { field: Field };
  let names: string[] | undefined;
  try {
    names = await presets(events, signal);
  } catch (error) {
    if (signal.aborted) return;
    ui.notify("Pi Context: " + (error as Error).message, "error");
  }
  function rowsFor(settings: Settings) {
    const rows: Row[] = [];
    function add(field: Field, label: string, value: string | number, hint: string,
      action: SettingRow["action"] = "open", gap = false) {
      rows.push({ field, label, value: String(value), hint, action, gap });
    }
    if (base.repair) add("repair", "Save repaired settings", "",
      "Replace pi-child.json with these settings. Esc leaves it unchanged.", "save");
    else add("scope", "Apply changes to", session.sessionOnly ? "This session only" : "Saved settings",
      session.sessionOnly ? "Changes apply only to this session. Saved settings stay unchanged."
        : "Changes are saved in pi-child.json. Press Enter to edit only this session.", "switch");
    add("model", "Model (Standard)", settings.model ?? "Not set", base.repair
      ? "Choose a model and thinking level before saving the repair."
      : "For implementation, debugging and review. Used for all tasks when Light is off.", "open", true);
    add("thinking", "Thinking", settings.thinking ?? "Not set", settings.model
      ? "Available thinking levels depend on the Standard model."
      : "Select an available child model first.", settings.model ? "open" : "select");
    const preset = settings.contextPreset ?? (names ? "Default" : undefined);
    if (preset !== undefined) add("contextPreset", "Pi Context", preset, "Choose the Standard child preset.");
    const light = settings.light;
    add("light", "Light model", light?.model ?? "Off",
      "Make Light the default for checks and broader searches. Uses read and bash, not a sandbox.", "open", true);
    if (light) {
      add("lightThinking", "Light thinking", light.thinking, "Choose a thinking level for Light.");
      if (names || light.contextPreset) add("lightPreset", "Light Pi Context", light.contextPreset ?? "Default",
        "Choose a saved copy of Bundled · Light Worker for Light tasks.");
      add("disableLight", "Remove Light", "", "Remove Light settings and use Standard by default.", "open");
    }
    add("agentInterface", "Agent interface", interfaces[settings.agentInterface],
      "Choose CLI or direct tools. Use /reload to switch a running parent.", "open", true);
    add("concurrency", "Max concurrent children", settings.concurrency,
      "Extra children wait in the queue until a slot opens.", "edit");
    add("launches", "Max launches per request", settings.launches,
      "Queued, failed and cancelled children count toward this limit.", "edit");
    add("timeoutMinutes", "Child timeout (minutes)", settings.timeoutMinutes,
      "Time spent waiting in the queue does not count toward the timeout.", "edit");
    add("stalls", "Stall detection", (settings.stalls ?? defaultStalls).enabled ? "On" : "Off",
      "Configure warnings, timeouts and retries for stalled children.");
    if (ctx.mode === "tui") {
      add("bottomBar", "Bottom bar", settings.bottomBar ? "Custom" : "Default",
        "Choose which child statistics to show and in what order.", "open", true);
      add("view", "Children list", isDeepStrictEqual(settings.view ?? defaultView, defaultView) ? "Default" : "Custom",
        "Filter the list and choose how much detail to show for each child.");
    }
    return rows;
  }
  while (!signal.aborted) {
    const live = session.effective(base.settings);
    if (!base.repair) settings = session.sessionOnly ? live : base.settings;
    const rows = rowsFor(settings);
    if (!base.repair && Object.keys(session.overrides).length) {
      const other = rowsFor(session.sessionOnly ? base.settings : live);
      for (const row of rows) {
        const alternate = other.find(r => r.field === row.field);
        if (alternate && alternate.value !== row.value) {
          row.note = `(${session.sessionOnly ? "saved" : "session"}: ${alternate.value})`;
        } else if (Object.hasOwn(session.overrides, row.field)) {
          row.note = "(session override)";
        }
      }
    }
    const tasks = activity();
    if (tasks.length) rows.push({ field: "tasks", label: "Tasks this request", value: String(tasks.length),
      hint: "Inspect a snapshot of the children submitted in this request.", action: "open", gap: true });
    let index: number | undefined;
    if (ctx.mode === "tui") index = await selectSetting(ui, rows, !!base.repair, signal);
    else {
      const choices = rows.map(row => row.field === "repair" ? row.label
        : row.label.padEnd(27) + row.value + (row.note ? "   " + row.note : ""));
      const choice = await ui.select("Pi Child", choices, { signal });
      if (choice) index = choices.indexOf(choice);
    }
    if (signal.aborted || index === undefined || !rows[index]) return;
    const { field, label } = rows[index];
    if (field === "scope") {
      if (!await save({ settingsScope: session.sessionOnly ? "global" : "session" })) return;
      session.sessionOnly = !session.sessionOnly;
      continue;
    }
    if (field === "repair") {
      if (!await save(settings)) return;
      change(session.effective(base.settings));
      ui.notify("Pi Child settings saved.", "info");
      continue;
    }
    if (field === "stalls") {
      if (!await editStalls(ui, settings.stalls, signal, stalls => apply({ stalls }))) return;
      continue;
    }
    if (field === "tasks") {
      const current = activity();
      if (!current.length) continue;
      const summaries = current.map(taskSummary);
      const selected = await ui.select("Tasks this request", summaries);
      const task = selected && current[summaries.indexOf(selected)];
      if (task) ui.notify(taskSummary(task), "info");
      continue;
    }
    const light = settings.light;
    const patch: Partial<Settings> = {};
    if (field === "agentInterface") {
      const choices = Object.values(interfaces);
      if (settings.agentInterface === "tools") choices.reverse();
      const selected = await ui.select(label, choices, { signal });
      if (!selected || !choices.includes(selected)) continue;
      patch.agentInterface = selected === interfaces.tools ? "tools" : "cli";
      if (!session.sessionOnly && !session.overrides.agentInterface && patch.agentInterface === settings.agentInterface) continue;
    } else if (field === "disableLight") {
      if (!await ui.confirm("Remove Light?", "Remove Light settings and use Standard by default.", { signal })) continue;
      patch.light = undefined;
    } else if (field === "contextPreset" || field === "lightPreset") {
      const choices = names ? [...names] : ["Default"];
      const current = choices.indexOf((field === "lightPreset" ? light?.contextPreset : settings.contextPreset) ?? "Default");
      if (current > 0) choices.unshift(...choices.splice(current, 1));
      const selected = await ui.select(label, choices, { signal });
      if (selected === undefined || !choices.includes(selected)) continue;
      if (field === "contextPreset") patch.contextPreset = selected;
      else if (light) patch.light = { ...light, contextPreset: selected };
    } else if (field === "model" || field === "thinking" || field === "light" || field === "lightThinking") {
      const isLight = field === "light" || field === "lightThinking";
      let model = isLight ? light?.model : settings.model;
      if (field === "model" || field === "light") {
        model = await selectModel(ctx, model, isLight);
        if (!model) continue;
      }
      const { levels } = childModel(ctx, model);
      if (!model || !levels.length) {
        ui.notify("Select an available child model first.", "warning");
        continue;
      }
      const thinking = await ui.select("Thinking  ·  " + model, levels);
      if (!thinking) continue;
      // Always check model and thinking together for concurrent edits.
      if (isLight) patch.light = { ...light, model, thinking };
      else Object.assign(patch, { model, thinking });
    } else if (field === "view") {
      const view = await editView(ui, settings.view ?? defaultView, history, signal);
      if (!view) continue;
      patch.view = view;
    } else if (field === "bottomBar") {
      try {
        const layout = await editBar(ui, settings.bottomBar, preview, signal);
        if (!layout) continue;
        patch.bottomBar = layout;
      } finally {
        if (!signal.aborted) preview();
      }
    } else {
      const max = field === "timeoutMinutes" ? maxTimeoutMinutes : undefined;
      const value = await ui.input(label, String(settings[field]));
      if (value === undefined) continue;
      if (!/^\d+$/.test(value.trim()) || !validLimit(Number(value), max)) {
        ui.notify(max ? `Enter a whole number from 1 to ${max}.` : "Enter a positive whole number.", "warning");
        continue;
      }
      patch[field] = Number(value);
    }
    if (!await apply(patch)) return;
  }
}
