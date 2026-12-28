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
import type { Manager } from "./manager.ts";
import { defaultStalls, editStalls, readStalls, type StallSettings } from "./stall-settings.ts";
import type { Activity } from "./stalls.ts";
import { presets, type Events } from "./context.ts";

interface Profile {
  model: string;
  thinking: string;
  contextPreset?: string;
}

type NamedModels = Record<string, Pick<Profile, "model" | "thinking">>;

export interface Settings extends Partial<Profile> {
  models?: NamedModels;
  agentInterface: "cli" | "tools";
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

// Names go into shell commands and error messages, so keep them to one plain word.
function validAlias(name: string) {
  return /^[a-z0-9][\w.-]*$/i.test(name);
}

function readModels(raw: unknown): NamedModels | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const entries = Object.entries(raw).flatMap(([name, value]) => {
    const { model, thinking } = Object(value);
    return validAlias(name) && validName(model) && validName(thinking) ? [[name, { model, thinking }] as const] : [];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

// Light used to be the default child type, so its profile replaces the Standard one.
export function migrateLight<T extends object>(raw: T & { light?: unknown }): T {
  if (raw.light === undefined) return raw;
  const { model, thinking, contextPreset } = Object(raw.light);
  return { ...raw, light: undefined, model, thinking, contextPreset };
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
  if (raw?.light !== undefined) {
    const light = Object(raw.light);
    if (validName(light.model) && validName(light.thinking)) raw = migrateLight(raw);
    else {
      raw = { ...raw, light: undefined };
      repair = "Invalid Light child settings.";
    }
  }
  // Don't silently run unfiltered workers when upgrading from a custom launcher.
  if (raw?.launchArgsCommand !== undefined) {
    repair = "Launch commands were removed. Check your preset in /pi-child before saving.";
  }
  const contextPreset = validName(raw?.contextPreset) ? raw.contextPreset : undefined;
  if (raw?.contextPreset !== undefined && !contextPreset) repair ??= "Invalid Pi Context preset.";
  const bottomBar = readBar(raw?.bottomBar);
  const view = readView(raw?.view);
  const stalls = readStalls(raw?.stalls);
  const models = readModels(raw?.models);
  const settings: Settings = {
    agentInterface: raw?.agentInterface === "tools" ? "tools" : defaults.agentInterface,
    ...(bottomBar && { bottomBar }),
    ...(view && { view }),
    ...(stalls && { stalls }),
    ...(models && { models }),
    contextPreset,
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
      this.overrides = { ...launchOverrides(), ...this.overrides };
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

// A launcher can choose the child model for one Pi process. The choices act as
// session overrides, so /pi-child shows them and saved settings stay unchanged.
export function launchOverrides(source = process.env.PI_CHILD_LAUNCH): Partial<Profile> {
  if (!source) return {};
  let launch: unknown;
  try {
    launch = JSON.parse(source);
  } catch {
    // Reported below with other invalid values.
  }
  if (!launch || typeof launch !== "object" || Array.isArray(launch)) throw new Error("Invalid PI_CHILD_LAUNCH.");
  const overrides: Partial<Profile> = {};
  for (const key of ["model", "thinking"] as const) {
    const value = (launch as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (!validName(value)) throw new Error("Invalid PI_CHILD_LAUNCH.");
    overrides[key] = value;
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
  if (signal.aborted || current.repair ||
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

// A named model replaces the default model and thinking level for one child.
export function namedModel(settings: Settings, name: string): Settings {
  const models = settings.models ?? {};
  if (Object.hasOwn(models, name)) return { ...settings, ...models[name] };
  throw new Error(`Unknown child model ${JSON.stringify(name)}. Named models in /pi-child: ${Object.keys(models).join(", ") || "none"}.`);
}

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
  ui.setWidget("pi-child-model", ["Pi Child · Choose a thinking level next to set the child model."]);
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

async function selectProfile(ctx: ExtensionContext, current: string | undefined, pick: boolean) {
  const model = pick ? await selectModel(ctx, current) : current;
  if (pick && !model) return;
  const { levels } = childModel(ctx, model);
  if (!model || !levels.length) {
    ctx.ui.notify("Select an available child model first.", "warning");
    return;
  }
  const thinking = await ctx.ui.select("Thinking  ·  " + model, levels);
  return thinking ? { model, thinking } : undefined;
}

async function editModels(ctx: ExtensionContext, initial: NamedModels | undefined, signal: AbortSignal,
  save: (models: NamedModels | undefined) => Promise<boolean>) {
  const { ui } = ctx;
  const add = "Add a model";
  let models = initial ?? {};
  while (!signal.aborted) {
    const names = Object.keys(models);
    const rows = names.map(name => `${name.padEnd(15)} ${models[name].model}  ·  ${models[name].thinking}`);
    const choice = await ui.select("Named models", [...rows, add], { signal });
    if (!choice || signal.aborted) break;
    let name: string | undefined = names[rows.indexOf(choice)];
    const next = { ...models };
    let action = "Change model";
    if (name) {
      const selected = await ui.select(name, [action, "Remove"], { signal });
      if (!selected) continue;
      action = selected;
    } else {
      name = (await ui.input("Name, such as opus", "", { signal }))?.trim();
      if (name === undefined) continue;
      if (!validAlias(name) || Object.hasOwn(models, name)) {
        ui.notify("Enter a new name using letters, digits, dots, dashes or underscores.", "warning");
        continue;
      }
    }
    if (action === "Remove") delete next[name];
    else {
      const profile = await selectProfile(ctx, models[name]?.model, true);
      if (!profile) continue;
      next[name] = profile;
    }
    if (!await save(Object.keys(next).length ? next : undefined)) return false;
    models = next;
  }
  return true;
}

interface TaskSummary {
  state: string;
  name: string;
  activity?: Activity;
}

function taskSummary({ state, name, activity }: TaskSummary) {
  const parts = [state];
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
  type Field = keyof Settings | "scope" | "repair" | "tasks";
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
    add("model", "Model", settings.model ?? "Not set", base.repair
      ? "Choose a model and thinking level before saving the repair."
      : "For research, audits and checks. Children use read and bash, not a sandbox.", "open", true);
    add("thinking", "Thinking", settings.thinking ?? "Not set", settings.model
      ? "Available thinking levels depend on the child model."
      : "Select an available child model first.", settings.model ? "open" : "select");
    const preset = settings.contextPreset ?? (names ? "Default" : undefined);
    if (preset !== undefined) add("contextPreset", "Pi Context", preset, "Choose the child preset, such as a saved copy of Bundled · Light Worker.");
    add("models", "Named models", Object.keys(settings.models ?? {}).join(", ") || "None",
      "Name models, such as opus, so you can ask for one by name. Other children use the default above.");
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
    if (field === "models") {
      if (!await editModels(ctx, settings.models, signal, models => apply({ models }))) return;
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
    const patch: Partial<Settings> = {};
    if (field === "agentInterface") {
      const choices = Object.values(interfaces);
      if (settings.agentInterface === "tools") choices.reverse();
      const selected = await ui.select(label, choices, { signal });
      if (!selected || !choices.includes(selected)) continue;
      patch.agentInterface = selected === interfaces.tools ? "tools" : "cli";
      if (!session.sessionOnly && !session.overrides.agentInterface && patch.agentInterface === settings.agentInterface) continue;
    } else if (field === "contextPreset") {
      const choices = names ? [...names] : ["Default"];
      const current = choices.indexOf(settings.contextPreset ?? "Default");
      if (current > 0) choices.unshift(...choices.splice(current, 1));
      const selected = await ui.select(label, choices, { signal });
      if (selected === undefined || !choices.includes(selected)) continue;
      patch.contextPreset = selected;
    } else if (field === "model" || field === "thinking") {
      const profile = await selectProfile(ctx, settings.model, field === "model");
      if (!profile) continue;
      // Always check model and thinking together for concurrent edits.
      Object.assign(patch, profile);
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
