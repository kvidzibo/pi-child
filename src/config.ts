import { constants, copyFile, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import lockfile from "proper-lockfile";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import { getAgentDir, ModelSelectorComponent, type ExtensionCommandContext, type ExtensionContext, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { defaultBar, readBar, type BarItem } from "./bar.ts";
import { defaultView, readView, type View } from "./view.ts";
import { editBar } from "./bar-editor.ts";
import { available, refresh } from "./catalog.ts";
import { cleanPrompt, duration } from "./format.ts";
import { editView } from "./overview.ts";
import { inputNumber, selectRow, type SettingRow } from "./settings-menu.ts";
import type { Manager } from "./manager.ts";
import { defaultStalls, editStalls, readStalls, type StallSettings } from "./stall-settings.ts";
import type { Activity } from "./stalls.ts";
import { presets, type Events } from "./context.ts";

interface Profile {
  model: string;
  thinking: string;
  contextPreset?: string;
}

type Roles = Record<string, Profile>;

export interface Settings extends Partial<Profile> {
  roles?: Roles;
  // Unset means the model, thinking level and preset above.
  defaultRole?: string;
  agentInterface: "cli" | "tools";
  bottomBar?: BarItem[];
  view?: View;
  stalls?: StallSettings;
  concurrency: number;
  launches: number;
  timeoutMinutes: number;
}

// Role names have no spaces, so this can't clash with one.
const noRole = "No role";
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

function readRoles(raw: unknown): Roles | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const entries = Object.entries(raw).flatMap(([name, value]) => {
    const { model, thinking, contextPreset } = Object(value);
    // Drop a role with a bad preset instead of running it unfiltered.
    return validAlias(name) && validName(model) && validName(thinking) && (contextPreset === undefined || validName(contextPreset))
      ? [[name, { model, thinking, ...(contextPreset && { contextPreset }) }] as const] : [];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

// Light used to be the default child type, so its profile replaces the Standard one.
function migrateLight<T extends object>(raw: T & { light?: unknown }): T {
  if (raw.light === undefined) return raw;
  const { model, thinking, contextPreset } = Object(raw.light);
  return { ...raw, light: undefined, model, thinking, contextPreset };
}

// Roles replaced named models, which had no preset of their own.
function migrateModels<T extends object>(raw: T & { models?: unknown; roles?: unknown }): T {
  if (!("models" in raw)) return raw;
  const { models, ...rest } = raw;
  const roles = models && Object.fromEntries(Object.entries(models).map(([name, value]) => {
    const { model, thinking } = Object(value);
    return [name, { model, thinking }];
  }));
  return { ...rest, roles: raw.roles ?? roles } as unknown as T;
}

export function migrate<T extends object>(raw: T): T {
  return migrateModels(migrateLight(raw));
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
  if (raw) raw = migrateModels(raw);
  // Don't silently run unfiltered workers when upgrading from a custom launcher.
  if (raw?.launchArgsCommand !== undefined) {
    repair = "Launch commands were removed. Check your preset in /pi-child before saving.";
  }
  const contextPreset = validName(raw?.contextPreset) ? raw.contextPreset : undefined;
  if (raw?.contextPreset !== undefined && !contextPreset) repair ??= "Invalid Pi Context preset.";
  const bottomBar = readBar(raw?.bottomBar);
  const view = readView(raw?.view);
  const stalls = readStalls(raw?.stalls);
  const roles = readRoles(raw?.roles);
  const settings: Settings = {
    agentInterface: raw?.agentInterface === "tools" ? "tools" : defaults.agentInterface,
    ...(bottomBar && { bottomBar }),
    ...(view && { view }),
    ...(stalls && { stalls }),
    ...(roles && { roles }),
    ...(validName(raw?.defaultRole) && { defaultRole: raw.defaultRole }),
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

  effective(saved: Settings): Settings {
    const settings = { ...saved, ...this.overrides };
    if (!missingDefault(settings)) return settings;
    // Another edit removed or hid the default role. Follow the saved roles again.
    delete this.overrides.roles;
    delete this.overrides.defaultRole;
    return { ...saved, ...this.overrides };
  }
}

export async function loadSettings(session = new SessionSettings()): Promise<Settings> {
  const { settings, repair, raw } = parseSettings(await readSource(join(getAgentDir(), "pi-child.json")));
  if (repair) throw new Error(repair);
  session.sessionOnly = raw?.settingsScope === "session";
  return session.effective(settings);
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

async function saveSettings(file: string, base: ReturnType<typeof parseSettings>, patch: Edit, signal: AbortSignal, backup?: string) {
  // Serialize Pi Child writers, but never hold the lock across a dialog.
  const release = await lockfile.lock(file, { realpath: false, retries: { retries: 5, minTimeout: 20 } });
  const temp = file + "." + randomUUID();
  let unusedBackup: string | undefined;
  try {
    const current = parseSettings(await readSource(file));
    if (base.source !== current.source) {
      // Repair authorizes replacing only the exact file the user reviewed.
      if (base.repair || current.repair || current.source === undefined) return;
      if (!("settingsScope" in patch)) {
        const fields = Object.keys(patch) as (keyof Settings)[];
        // The default role must exist, so either change conflicts with the other.
        if ("roles" in patch || "defaultRole" in patch) fields.push("roles", "defaultRole");
        if (fields.some(key => !isDeepStrictEqual(base.settings[key], current.settings[key]))) return;
      }
    }
    const raw = "settingsScope" in patch ? { ...current.raw, ...patch }
      : { ...current.settings, ...current.raw, agentInterface: current.settings.agentInterface, ...patch, launchArgsCommand: undefined };
    const source = JSON.stringify(raw, null, 2) + "\n";
    await writeFile(temp, source, { mode: 0o600 });
    if (backup) {
      await copyFile(file, backup, constants.COPYFILE_EXCL);
      unusedBackup = backup;
    }
    // An external editor need not honor our lock.
    if (await readSource(file) !== current.source || signal.aborted) return;
    await rename(temp, file);
    unusedBackup = undefined;
    return parseSettings(source);
  } finally {
    await release();
    await rm(temp, { force: true });
    if (unusedBackup) await rm(unusedBackup, { force: true });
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

function missingDefault({ roles, defaultRole }: Settings) {
  return defaultRole !== undefined && !Object.hasOwn(roles ?? {}, defaultRole);
}

// A role replaces the model, thinking level and preset for one child. A role
// without a preset uses the general one.
export function childProfile(settings: Settings, role?: string): Settings {
  const name = role ?? settings.defaultRole;
  if (name === undefined) return settings;
  const roles = settings.roles ?? {};
  if (Object.hasOwn(roles, name)) return { ...settings, ...roles[name] };
  throw new Error(`Unknown child role ${JSON.stringify(name)}. Roles in /pi-child: ${Object.keys(roles).join(", ") || "none"}.`);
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

// Pi's own descriptions of the thinking levels.
const levelHints: Record<string, string> = {
  off: "No reasoning", minimal: "Very brief reasoning", low: "Light reasoning", medium: "Moderate reasoning",
  high: "Deep reasoning", xhigh: "Extra-high reasoning", max: "Maximum reasoning",
};

async function selectProfile(ctx: ExtensionContext, { model: current, thinking: level }: Partial<Profile>, pick: boolean, signal: AbortSignal) {
  const model = pick ? await selectModel(ctx, current) : current;
  if (pick && !model) return;
  const { levels } = childModel(ctx, model);
  if (!model || !levels.length) {
    ctx.ui.notify("Select an available child model first.", "warning");
    return;
  }
  const index = level === undefined ? -1 : levels.indexOf(level);
  // Never start on "off" by default: a second Enter would save it.
  const start = index < 0 ? Math.floor(levels.length / 2) : index;
  const missing = level !== undefined && index < 0 && `${model} does not support ${level}.`;
  if (ctx.mode !== "tui") {
    const choices = [levels[start], ...levels.filter((_, i) => i !== start)];
    const note = missing ? "  ·  " + missing : level ? "  ·  now " + level : "";
    const thinking = await ctx.ui.select("Thinking  ·  " + model + note, choices, { signal });
    return thinking ? { model, thinking } : undefined;
  }
  const hint = missing ? missing + " Choose another level." : "Applies to new children.";
  const rows = levels.map((label, i): SettingRow =>
    ({ label, value: levelHints[label] ?? "", hint, action: "select", ...(i === index && { note: "(current)" }) }));
  const choice = await selectRow(ctx, rows, signal, { title: "Thinking · " + model, start, exit: "cancel" });
  return choice === undefined ? undefined : { model, thinking: levels[choice] };
}

async function selectPreset(ui: ExtensionContext["ui"], names: string[] | undefined, current: string | undefined, signal: AbortSignal) {
  const choices = names ? [...names] : ["Default"];
  const index = choices.indexOf(current ?? "Default");
  if (index > 0) choices.unshift(...choices.splice(index, 1));
  const selected = await ui.select("Pi Context", choices, { signal });
  return selected !== undefined && choices.includes(selected) ? selected : undefined;
}

async function editRoles(ctx: ExtensionContext, { roles: initial, defaultRole, contextPreset }: Settings,
  presetNames: string[] | undefined, signal: AbortSignal, save: (patch: Partial<Settings>) => Promise<boolean>) {
  const { ui } = ctx;
  const add = "Add a role";
  let roles = initial ?? {};
  while (!signal.aborted) {
    const names = Object.keys(roles);
    const rows = names.map(name => {
      const { model, thinking, contextPreset } = roles[name];
      return `${name.padEnd(15)} ${[model, thinking, contextPreset].filter(Boolean).join("  ·  ")}`;
    });
    const choice = await ui.select("Roles", [...rows, add], { signal });
    if (!choice || signal.aborted) break;
    let name: string | undefined = names[rows.indexOf(choice)];
    const patch: Partial<Settings> = {};
    const next = { ...roles };
    let action: string | undefined;
    if (name) {
      action = await ui.select(name, ["Change model", ...(presetNames || roles[name].contextPreset ? ["Change Pi Context"] : []), "Remove"], { signal });
      if (!action) continue;
    } else {
      name = (await ui.input("Name, such as reviewer", "", { signal }))?.trim();
      if (name === undefined) continue;
      if (!validAlias(name) || Object.hasOwn(roles, name)) {
        ui.notify("Enter a new name using letters, digits, dots, dashes or underscores.", "warning");
        continue;
      }
    }
    if (action === "Remove") {
      delete next[name];
      if (name === defaultRole) patch.defaultRole = defaultRole = undefined;
    } else {
      if (action !== "Change Pi Context") {
        const profile = await selectProfile(ctx, roles[name] ?? {}, true, signal);
        if (!profile) continue;
        next[name] = { ...roles[name], ...profile };
      }
      if (action === "Change Pi Context" || (!action && presetNames)) {
        const preset = await selectPreset(ui, presetNames, roles[name]?.contextPreset ?? contextPreset, signal);
        if (!preset) continue;
        next[name] = { ...next[name], contextPreset: preset };
      }
    }
    patch.roles = Object.keys(next).length ? next : undefined;
    if (!await save(patch)) return false;
    roles = next;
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
  history: () => Manager["allTasks"] = () => [], session = new SessionSettings()): Promise<"children" | undefined> {
  const { ui } = ctx;
  const file = join(getAgentDir(), "pi-child.json");
  let base = parseSettings(await readSource(file));
  session.sessionOnly = base.raw?.settingsScope === "session";
  let settings = base.settings;
  // Name the backup up front, so the menu can say where it will be.
  const backup = file + ".backup-" + new Date().toISOString().replace(/[:.]/g, "-");
  const repairHint = (base.raw ? "Save repaired settings replaces pi-child.json with the settings shown here."
    : "Save repaired settings resets everything to defaults, except what you change here.")
    + " The current file will be kept as " + backup + ".";
  if (base.repair) ui.notify(base.repair + " " + repairHint, "warning");
  async function save(patch: Edit) {
    const saved = await saveSettings(file, base, patch, signal, base.repair && backup);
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
  type Field = keyof Settings | "scope" | "repair" | "tasks" | "children";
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
    if (!base.repair) add("scope", "Apply changes to", session.sessionOnly ? "This session only" : "Saved settings",
      session.sessionOnly ? "Changes apply only to this session. Saved settings stay unchanged."
        : "Changes are saved in pi-child.json. Press Enter to edit only this session.", "switch");
    const roles = Object.keys(settings.roles ?? {});
    const { defaultRole } = settings;
    if (defaultRole || roles.length) add("defaultRole", "Default role", defaultRole ?? noRole,
      "Children use this role unless you ask for another. " + noRole + " uses a separate model and thinking level.", "open", true);
    // The default role supplies these, so only show them when they apply.
    if (!defaultRole) {
      add("model", "Model", settings.model ?? "Not set", base.repair
        ? "Choose a model and thinking level before saving the repair."
        : "For research, audits and checks. Children use read and bash, not a sandbox.", "open", !roles.length);
      add("thinking", "Thinking", settings.thinking ?? "Not set", settings.model
        ? "Available thinking levels depend on the child model."
        : "Select an available child model first.", settings.model ? "open" : "select");
    }
    const preset = settings.contextPreset ?? (names ? "Default" : undefined);
    if (preset !== undefined && (!defaultRole || Object.values(settings.roles ?? {}).some(role => !role.contextPreset))) {
      add("contextPreset", "Pi Context", preset, "Choose the child preset, such as a saved copy of Bundled · Light Worker.");
    }
    add("roles", "Roles", roles.join(", ") || "None",
      "Name a model, thinking level and Pi Context preset, such as reviewer, then ask for that role or make it the default.");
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
      add("bottomBar", "Bottom bar", isDeepStrictEqual(settings.bottomBar ?? defaultBar, defaultBar) ? "Default" : "Custom",
        "Choose which child statistics to show and in what order.", "open", true);
      add("view", "Children list", isDeepStrictEqual(settings.view ?? defaultView, defaultView) ? "Default" : "Custom",
        "Filter the list and choose how much detail to show for each child.");
    }
    if (base.repair) add("repair", "Save repaired settings", "", repairHint, "save", true);
    return rows;
  }
  let last: Field | undefined;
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
    const children = history();
    if (ctx.mode === "tui") {
      const running = children.filter(t => t.state === "running").length;
      if (children.length) {
        rows[0].gap = true;
        rows.unshift({ field: "children", label: "Show children", value: children.length + (running ? ` · ${running} running` : ""),
          hint: "See what each child is doing, read reports, ask one to wrap up or kill it.", action: "open" });
      }
    } else if (tasks.length) rows.push({ field: "tasks", label: "Tasks this request", value: String(tasks.length),
      hint: "Inspect a snapshot of the children submitted in this request.", action: "open", gap: true });
    // Keep the place after a change. At first, skip the scope switch: Enter would flip it.
    const start = [last, "children", "defaultRole", "model"].map(field => rows.findIndex(r => r.field === field)).find(i => i >= 0);
    const index = await selectRow(ctx, rows, signal, { start, repair: !!base.repair });
    if (signal.aborted || index === undefined) return;
    const { field, label } = rows[index];
    last = field;
    if (field === "children") return field;
    if (field === "scope") {
      if (!await save({ settingsScope: session.sessionOnly ? "global" : "session" })) return;
      session.sessionOnly = !session.sessionOnly;
      continue;
    }
    if (field === "repair") {
      if (!await save(settings)) return;
      change(session.effective(base.settings));
      ui.notify("Pi Child settings saved. The old file is " + backup + ".", "info");
      continue;
    }
    if (field === "stalls") {
      if (!await editStalls(ctx, settings.stalls, signal, stalls => apply({ stalls }))) return;
      continue;
    }
    if (field === "roles") {
      if (!await editRoles(ctx, settings, names, signal, apply)) return;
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
      const selected = await selectPreset(ui, names, settings.contextPreset, signal);
      if (!selected) continue;
      patch.contextPreset = selected;
    } else if (field === "defaultRole") {
      const choices = [...Object.keys(settings.roles ?? {}), noRole];
      const current = choices.indexOf(settings.defaultRole ?? noRole);
      if (current > 0) choices.unshift(...choices.splice(current, 1));
      const selected = await ui.select(label, choices, { signal });
      if (!selected || !choices.includes(selected)) continue;
      patch.defaultRole = selected === noRole ? undefined : selected;
    } else if (field === "model" || field === "thinking") {
      const profile = await selectProfile(ctx, settings, field === "model", signal);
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
      const value = await inputNumber(ui, label, settings[field], signal);
      if (value === undefined) continue;
      if (!/^\d+$/.test(value) || !validLimit(Number(value), max)) {
        ui.notify(max ? `Enter a whole number from 1 to ${max}.` : "Enter a positive whole number.", "warning");
        continue;
      }
      patch[field] = Number(value);
    }
    if (!await apply(patch)) return;
  }
}
