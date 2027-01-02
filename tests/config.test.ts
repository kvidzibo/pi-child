import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { initTheme, ModelSelectorComponent, type ExtensionAPI, type ExtensionCommandContext,
  type ExtensionContext, type SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import piChild from "../index.ts";
import { available, refresh } from "../src/catalog.ts";
import { defaultBar } from "../src/bar.ts";
import { defaultView } from "../src/view.ts";
import type { Events } from "../src/context.ts";
import { childProfile, configured, defaults, loadSettings, menu, migrate, saveView, SessionSettings, type Settings } from "../src/config.ts";
import { defaultStalls, type StallSettings } from "../src/stall-settings.ts";

const plainTheme = {
  fg: (_color: string, value: string) => value,
  bg: (_color: string, value: string) => value,
  bold: (value: string) => value,
} as ExtensionContext["ui"]["theme"];
const noContext = { on() { return () => {}; }, emit() {} };
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
let agent: string;
before(async () => {
  agent = await mkdtemp(join(tmpdir(), "pi-child-config-"));
  process.env.PI_CODING_AGENT_DIR = agent;
});
after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  await rm(agent, { recursive: true, force: true });
});

test("only an explicit tools interface opts out of the CLI", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  assert.equal((await loadSettings()).agentInterface, "cli");
  for (const agentInterface of [undefined, null, true, "direct", "CLI", "cli", "tools"]) {
    await writeFile(file, JSON.stringify({ agentInterface }));
    assert.equal((await loadSettings()).agentInterface, agentInterface === "tools" ? "tools" : "cli");
  }
});

test("missing, invalid and overflowing timeouts retain the ten-minute default", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  for (const timeoutMinutes of [undefined, 0, -1, 1.5, "5", 35_792]) {
    await writeFile(file, JSON.stringify({ timeoutMinutes }));
    assert.equal((await loadSettings()).timeoutMinutes, 10);
  }
});

test("a former Light profile becomes the child profile, and a malformed one needs repair", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  const load = async (light: unknown) => {
    await writeFile(file, JSON.stringify({ model: "fixture/worker", thinking: "high", contextPreset: "Worker", light }));
    const { model, thinking, contextPreset } = await loadSettings();
    return { model, thinking, contextPreset };
  };
  const light = { model: "fixture/cheap", thinking: "low" };
  assert.deepEqual(await load(light), { ...light, contextPreset: undefined });
  assert.deepEqual(await load({ ...light, contextPreset: "Lean" }), { ...light, contextPreset: "Lean" });
  for (const invalid of [null, false, {}]) await assert.rejects(load(invalid), /Invalid Light child settings/);
  await assert.rejects(load({ ...light, contextPreset: "bad\nname" }), /Invalid Pi Context preset/);
});

test("stall settings default missing and invalid groups without undoing opt-outs", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  async function load(stalls: unknown) {
    await writeFile(file, JSON.stringify({ stalls, launches: 5 }));
    const settings = await loadSettings();
    assert.equal(settings.launches, 5);
    return settings.stalls;
  }
  assert.deepEqual(defaultStalls, {
    enabled: true, notifyParent: true, retry: true, startupWarn: 30, startupTimeout: 60,
    modelWarn: 60, modelRetry: 120, retryNotify: 60,
    commandTimeout: 60, toolWarn: 60, toolNotify: 180, toolEscalate: 300,
    runtimeWarn: 50, runtimeNotify: 80, runtimeFinal: 90,
  });
  for (const invalid of [undefined, null, [], false, { enabled: 0 }, { retry: "false" },
    { startupWarn: -1 }, { startupWarn: 60 }, { startupTimeout: 0 }, { startupTimeout: 2147484 },
    { modelWarn: 120 }, { modelRetry: 0 }, { retryNotify: 120 }, { toolWarn: -1 }, { toolNotify: 1.5 },
    { commandTimeout: -1 }, { commandTimeout: "60" }, { commandTimeout: 0.5 }, { commandTimeout: 2147484 },
    { toolEscalate: 2147484 }, { toolNotify: 0, toolEscalate: 60 }, { runtimeFinal: 100 },
    { runtimeWarn: 90, runtimeNotify: 0 }, { runtimeNotify: "80" }]) {
    assert.equal(await load(invalid), undefined);
  }
  const valid = { enabled: false, retry: false, notifyParent: false, modelWarn: 0, modelRetry: 1, retryNotify: 0,
    runtimeWarn: 0, runtimeNotify: 0, runtimeFinal: 99 };
  assert.deepEqual(await load({ ...valid, toolWarn: 90, toolNotify: 80 }), { ...defaultStalls, ...valid });
  assert.deepEqual(await load({ ...valid, startupWarn: 15, startupTimeout: 10 }), { ...defaultStalls, ...valid });
  assert.deepEqual(await load({ commandTimeout: 0, toolNotify: 1 }), { ...defaultStalls, commandTimeout: 0 });
  assert.deepEqual(await load({ commandTimeout: -1, toolWarn: 10 }), { ...defaultStalls, toolWarn: 10 });
  for (const tool of [{ toolWarn: 0, toolNotify: 300 }, { toolNotify: 599 }, { toolWarn: 400, toolNotify: 0 }]) {
    assert.deepEqual(await load(tool), { ...defaultStalls, ...tool, toolEscalate: 600 });
  }
  assert.equal(await load({ toolNotify: 600 }), undefined);
  assert.deepEqual(await load({ toolNotify: 299 }), { ...defaultStalls, toolNotify: 299 });
  const startup = { retry: false, startupWarn: 0, startupTimeout: 1 };
  assert.deepEqual(await load({ ...startup, modelRetry: 0 }), { ...defaultStalls, ...startup });
});

test("stall submenu validates before saving, persists each edit and restores defaults", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  const original = { ...defaults, model: "fixture/child", extra: true };
  await writeFile(file, JSON.stringify(original));
  const changes: (StallSettings | undefined)[] = [];
  const warnings: string[] = [];
  const choices = ["Stall detection", "Enabled", "Notify parent", "Retry stalled children",
    "Startup timeout", "Startup warning", "Startup timeout", "Model retry", "Retry notification", "Tool warning",
    "Runtime notification", "Runtime warning", "Tool notification", "Final runtime warning", "Default command timeout"];
  const inputs = ["30", "0", "15", "0", "120", "2e1", "50", "25", "0", "95", "0"];
  const ctx = { mode: "rpc", ui: {
    select(title: string, items: string[]) {
      const choice = choices.shift();
      if (!choice) return;
      assert.equal(title, choice === "Stall detection" ? "Pi Child" : "Stall detection");
      const row = items.find(item => item.startsWith(choice));
      assert.ok(row, choice);
      return row;
    },
    input: () => inputs.shift(),
    notify(message: string, kind: string) {
      assert.equal(kind, "warning");
      warnings.push(message);
    },
  } } as unknown as ExtensionCommandContext;
  const open = () => menu(noContext, ctx, next => changes.push(next.stalls), () => []);
  await open();
  assert.equal(inputs.length, 0);
  assert.equal(warnings.length, 5);
  assert.equal(changes.length, 9);
  const stalls = { ...defaultStalls, enabled: false, notifyParent: false, retry: false, commandTimeout: 0,
    startupWarn: 0, startupTimeout: 15, runtimeWarn: 25, toolNotify: 0, runtimeFinal: 95 };
  assert.deepEqual(changes.at(-1), stalls);
  assert.deepEqual((await loadSettings()).stalls, stalls);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { ...original, stalls });
  choices.push("Stall detection", "Restore defaults");
  await open();
  assert.equal(changes.at(-1), undefined);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), original);
});

function registerParent(pi: ExtensionAPI) {
  const depth = process.env.PI_SUBAGENT_DEPTH;
  try {
    delete process.env.PI_SUBAGENT_DEPTH;
    piChild(Object.assign({ registerMessageRenderer() {} }, pi));
  } finally {
    if (depth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
    else process.env.PI_SUBAGENT_DEPTH = depth;
  }
}

test("invalid settings stay disabled until explicitly repaired", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  for (const original of ["{", "[]", '{"launchArgsCommand":["old-command"],"launches":4}']) {
    await writeFile(file, original);
    let open!: () => Promise<void>;
    let startup!: () => Promise<void>;
    const choices: (string | undefined)[] = [];
    const ctx = {
      hasUI: true,
      ui: {
        notify() {},
        input: () => "7",
        select(title: string, items: string[]) {
          assert.equal(title, "Pi Child");
          const choice = choices.shift();
          if (!choice) return;
          const item = items.find(i => i.startsWith(choice));
          assert.ok(item);
          return item;
        },
      },
    } as unknown as ExtensionCommandContext;
    registerParent({
      events: noContext,
      getActiveTools() { assert.fail("invalid settings must not enable the CLI"); },
      on(name: string, fn: Function) {
        if (name === "session_start") startup = () => fn({ reason: "startup" }, ctx);
      },
      registerCommand(_name: string, command: { handler: Function }) {
        open = () => command.handler("", ctx);
      },
    } as unknown as ExtensionAPI);
    await startup();
    choices.push("Max concurrent");
    await open();
    assert.equal(await readFile(file, "utf8"), original);
    choices.push("Max concurrent", "Save repaired");
    await open();
    assert.equal(choices.length, 0);
    const saved = await loadSettings();
    assert.equal(saved.concurrency, 7);
    assert.equal(saved.launches, original.includes("launchArgsCommand") ? 4 : defaults.launches);
    assert.ok(!("launchArgsCommand" in JSON.parse(await readFile(file, "utf8"))));
  }
});

test("simultaneous menus preserve independent edits and unrelated keys", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  const original = { ...defaults, extra: "untouched" };
  await writeFile(file, JSON.stringify(original));
  const ready = Promise.withResolvers<void>();
  let waiting = 0;
  async function edit(field: string, value: string) {
    let selected = false;
    const ctx = { ui: {
      select(_title: string, items: string[]) {
        if (selected) return;
        selected = true;
        return items.find(item => item.startsWith(field));
      },
      async input() {
        if (++waiting === 2) ready.resolve();
        await ready.promise;
        return value;
      },
      notify: assert.fail,
    } } as unknown as ExtensionCommandContext;
    await menu(noContext, ctx, () => {}, () => []);
  }
  await Promise.all([edit("Max concurrent", "7"), edit("Max launches", "1")]);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { ...original, concurrency: 7, launches: 1 });
});

test("a conflicting edit or new repair requirement stops an open menu from saving", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  const legacy = JSON.stringify({ ...defaults, launchArgsCommand: ["legacy"] });
  for (const [original, replacement] of [
    ["{}", JSON.stringify({ concurrency: 2 })],
    ["{}", legacy],
    ["{}", "{"],
    [legacy, "{"],
  ]) {
    const files = await readdir(agent);
    await writeFile(file, original);
    const messages: string[] = [];
    const ctx = { ui: {
      async select(_title: string, items: string[]) {
        await writeFile(file, replacement);
        const choice = items.find(item => item.startsWith(original === legacy ? "Save repaired" : "Max concurrent"));
        assert.ok(choice);
        return choice;
      },
      input: () => "7",
      notify: (message: string) => messages.push(message),
    } } as unknown as ExtensionCommandContext;
    await menu(noContext, ctx, () => assert.fail("stale edit applied"), () => []);
    assert.match(messages.at(-1)!, /changed while editing/);
    assert.equal(await readFile(file, "utf8"), replacement);
    assert.deepEqual((await readdir(agent)).filter(name => name.includes(".backup-")),
      files.filter(name => name.includes(".backup-")));
  }
});

test("a restricted tool allowlist does not interrupt settings edits", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  await writeFile(file, JSON.stringify({ model: "fixture/worker", thinking: "high" }));
  const choices = ["Max concurrent", "Max launches"];
  const messages: string[] = [];
  const ctx = {
    hasUI: true,
    modelRegistry: {
      getAvailable: () => [{ provider: "fixture", id: "worker", reasoning: true }],
      getRegisteredProviderIds: () => [],
    },
    ui: {
      select: (_title: string, items: string[]) => {
        const choice = choices.shift();
        return choice && items.find(item => item.startsWith(choice));
      },
      input: () => "7",
      notify: (message: string) => messages.push(message),
    },
  } as unknown as ExtensionCommandContext;
  let open!: () => Promise<void>;
  registerParent({
    events: noContext, on() {}, getActiveTools: () => ["read"],
    registerCommand(_name: string, command: { handler: Function }) {
      open = () => command.handler("", ctx);
    },
  } as unknown as ExtensionAPI);
  await open();
  assert.match(messages[0], /allowlist excludes bash/);
  const saved = await loadSettings();
  assert.equal(saved.concurrency, 7);
  assert.equal(saved.launches, 7);
});

test("task selector and notifications show current activity without terminal controls", async t => {
  t.mock.method(performance, "now", () => 70_000);
  const activity = { label: "Tool: bash", since: 5000, warning: true, timeoutMinutes: 8 };
  let opened = false;
  const messages: string[] = [];
  const ctx = { ui: {
    select(title: string, items: string[]) {
      assert.ok(items.every(item => !/^(Pi Context|Launch command)/.test(item)));
      if (title === "Tasks this request") {
        assert.deepEqual(items, ["running  ·  ⚠ Tool: bash 1:05 (8m timeout)  ·  red next"]);
        activity.label = "Retry";
        activity.warning = false;
        return items[0];
      }
      if (!opened) {
        opened = true;
        return items.at(-1);
      }
    },
    notify(text: string) { messages.push(text); },
  } } as unknown as ExtensionCommandContext;
  await menu(noContext, ctx, () => assert.fail(), () => [
    { state: "running", name: "\x1b[31mred\x1b[0m\n\t\x07next\x7f", activity },
  ]);
  assert.deepEqual(messages, ["running  ·  Retry 1:05  ·  red next"]);
});

test("Pi Context saves explicit choices locally and prevents overlapping menus", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  const picks = [undefined, "Worker", "Default"];
  let open!: () => Promise<void>;
  const messages: string[] = [];
  const labels: string[] = [];
  const ctx = {
    hasUI: true,
    ui: {
      notify(message: string) { messages.push(message); },
      async select(title: string, choices: string[]) {
        if (title === "Pi Context") {
          assert.deepEqual(choices, picks.length === 1 ? ["Worker", "Default"] : ["Default", "Worker"]);
          await open();
          return picks.shift();
        }
        const row = choices.find(choice => choice.startsWith("Pi Context"));
        assert.ok(row);
        labels.push(row.slice(27));
        if (labels.length % 2) return row;
      },
    },
  } as unknown as ExtensionCommandContext;
  const pi: Pick<ExtensionAPI, "on" | "registerCommand" | "events"> = {
    on() { return () => {}; },
    registerCommand(_name, options) { open = () => options.handler("", ctx); },
    events: {
      on() { return () => {}; },
      emit(channel, payload) {
        assert.equal(channel, "pi-context:presets-v1");
        const { reply, ...data } = payload as { reply(value: Promise<string[]>): void };
        assert.deepEqual(data, {});
        reply(Promise.resolve(["Default", "Worker"]));
      },
    },
  };
  registerParent(pi as ExtensionAPI);
  await open();
  await assert.rejects(readFile(file), { code: "ENOENT" });
  await open();
  assert.equal((await loadSettings()).contextPreset, "Worker");
  await open();
  assert.equal((await loadSettings()).contextPreset, "Default");
  assert.deepEqual(labels, ["Default", "Default", "Default", "Worker", "Worker", "Default"]);
  assert.deepEqual(messages, Array(3).fill("Pi Child settings are already open."));
});

test("stalled Pi Context discovery allows shutdown, reopening, repair and unrelated edits", { timeout: 5000 }, async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  const original = JSON.stringify({ contextPreset: "Worker", launchArgsCommand: ["old"] });
  await writeFile(file, original);
  const requested = Promise.withResolvers<void>();
  const choices: string[] = [];
  const messages: string[] = [];
  let opens = 0;
  const ctx = { hasUI: true, ui: {
    notify(message: string) { messages.push(message); },
    input: () => "7",
    select(title: string, items: string[]) {
      assert.equal(title, "Pi Child");
      opens++;
      assert.ok(items.some(item => item.startsWith("Pi Context") && item.endsWith("Worker")));
      const choice = choices.shift();
      if (!choice) return;
      const row = items.find(item => item.startsWith(choice));
      assert.ok(row);
      return row;
    },
  } } as unknown as ExtensionCommandContext;
  let open!: () => Promise<void>;
  let shutdown!: (event: SessionShutdownEvent) => Promise<void>;
  registerParent({
    on(name: string, handler: typeof shutdown) {
      if (name === "session_shutdown") shutdown = handler;
    },
    registerCommand(_name: string, command: { handler: Function }) {
      open = () => command.handler("", ctx);
    },
    events: { ...noContext, emit(channel: string, { reply }: { reply(value: Promise<string[]>): void }) {
      assert.equal(channel, "pi-context:presets-v1");
      reply(new Promise(() => {}));
      requested.resolve();
    } },
  } as unknown as ExtensionAPI);
  const pending = open();
  await requested.promise;
  await shutdown({ type: "session_shutdown", reason: "quit" });
  await Promise.race([pending, new Promise<void>((_, reject) => {
    setImmediate(() => reject(new Error("Shutdown must not wait for the discovery deadline.")));
  })]);
  assert.equal(opens, 0);
  assert.ok(!messages.some(message => message.startsWith("Pi Context:")));
  assert.equal(await readFile(file, "utf8"), original);

  choices.push("Save repaired", "Max launches");
  await open();
  assert.equal(opens, 3);
  assert.ok(messages.some(message => /Pi Context: .*timed out/i.test(message)));
  const saved = await loadSettings();
  assert.equal(saved.launches, 7);
  assert.equal(saved.contextPreset, "Worker");
});

test("a failed Pi Context lookup reports the error without writing settings", async () => {
  const messages: string[] = [];
  const ctx = { ui: {
    notify(message: string) { messages.push(message); },
    select(_title: string, choices: string[]) {
      assert.ok(!choices.some(choice => choice.startsWith("Pi Context")));
    },
  } } as unknown as ExtensionCommandContext;
  await menu({ emit(channel, payload) {
    assert.equal(channel, "pi-context:presets-v1");
    (payload as { reply(value: Promise<string[]>): void }).reply(Promise.reject(new Error("Cannot list presets")));
  } }, ctx, () => assert.fail("unexpected save"), () => []);
  assert.deepEqual(messages, ["Pi Context: Cannot list presets"]);
  await assert.rejects(readFile(join(agent, "pi-child.json")), { code: "ENOENT" });
});

test("refresh includes empty built-ins and new configured providers, and reports batch timeouts", async () => {
  await writeFile(join(agent, "models.json"), `{
    "providers": { // Configured since startup
      "new-provider": { "baseUrl": "http://localhost:8080/v1", "oauth": "radius", },
      "dynamic": {}, // Refreshed separately
    }
  }`);
  let registered = ["dynamic"];
  const batches: (string[] | undefined)[] = [];
  const registry = {
    getRegisteredProviderIds: () => registered,
    getRegisteredProviderConfig: () => ({ refreshModels() {} }),
    getProvider: () => undefined,
    getAvailable: () => [],
    getAll: () => [],
    async refresh({ providers }: { providers?: string[] }) {
      if (providers?.length === 1 && providers[0] === "dynamic") return { aborted: false, errors: new Map() };
      batches.push(providers);
      return { aborted: true, errors: new Map() };
    },
  } as unknown as ExtensionContext["modelRegistry"];
  assert.ok((await refresh(registry)).errors.size);
  assert.ok(batches[0]?.includes("radius"));
  assert.ok(batches[0]?.includes("new-provider"));
  assert.ok(!batches[0]?.includes("dynamic"));
  registered = [];
  assert.ok((await refresh(registry)).errors.size);
  assert.equal(batches[1], undefined);
});

test("discovery failures never restore models removed by other providers", async () => {
  const model = (provider: string, id: string) => ({ provider, id });
  const slow = model("slow", "worker");
  const base = model("slow", "base-from-models-json");
  const kept = model("subset", "kept");
  const removed = model("subset", "removed");
  const empty = model("empty", "retired");
  const offline = model("offline", "offline");
  const broken = model("broken", "broken");
  const builtin = model("builtin", "static");
  const providers = new Map([slow, kept, empty, offline, broken].map(m => [m.provider, { id: m.provider }]));
  let live = [slow, kept, removed, empty, offline, broken, builtin];
  const finish = Promise.withResolvers<void>();
  const calls: string[] = [];
  let recover = false;
  const registry = {
    getRegisteredProviderIds: () => [...providers.keys()],
    getRegisteredProviderConfig: () => ({ refreshModels() {} }),
    getAll: () => live,
    getAvailable: () => live,
    getProvider: (id: string) => providers.get(id),
    hasConfiguredAuth: () => true,
    find: (id: string, name: string) => live.find(m => m.provider === id && m.id === name),
    async refresh({ providers: ids }: { providers: string[] }) {
      if (ids.length > 1) {
        assert.ok(ids.includes("builtin"));
        assert.ok(ids.every(id => !providers.has(id)));
        return { aborted: false, errors: new Map() };
      }
      const [id] = ids;
      calls.push(id);
      live = live.filter(m => m.provider !== id);
      const errors = new Map<string, Error>();
      if (id === "subset") live.push(kept);
      if (!recover) {
        if (id === "broken") throw new Error("provider threw");
        if (id === "offline") errors.set(id, new Error("offline"));
        if (id === "slow") {
          live.push(base);
          await finish.promise;
          return { aborted: true, errors };
        }
      }
      return { aborted: false, errors };
    },
  } as unknown as ExtensionContext["modelRegistry"];

  const running = refresh(registry);
  assert.equal(refresh(registry), running);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.sort(), [...providers.keys()].sort());
  const expected = new Set([kept, slow, base, offline, broken, builtin]);
  assert.deepEqual(new Set(available(registry)), expected);
  finish.resolve();
  const result = await running;
  assert.deepEqual([...result.errors.keys()].sort(), ["broken", "offline", "slow"]);
  assert.deepEqual(new Set(available(registry)), expected);
  recover = true;
  await refresh(registry);
  assert.deepEqual(new Set(available(registry)), new Set([kept, builtin]));
});

test("failed discovery retains missing models alongside seeds until logout or external refresh", async () => {
  const child = { provider: "dynamic", id: "child" };
  const seed = { ...child, id: "seed" };
  let live = [child, seed];
  let authenticated = true;
  let provider = { id: child.provider };
  const registry = {
    getRegisteredProviderIds: () => [provider.id],
    getRegisteredProviderConfig: () => ({ refreshModels() {} }),
    getAll: () => live,
    getAvailable: () => authenticated ? live : [],
    getProvider: () => provider,
    find: (_provider: string, id: string) => live.find(m => m.id === id),
    hasConfiguredAuth: () => authenticated,
    async refresh({ providers }: { providers: string[] }) {
      if (!providers.includes(provider.id)) return { aborted: false, errors: new Map() };
      live = [seed];
      return { aborted: false, errors: new Map([[provider.id, new Error("offline")]]) };
    },
  } as unknown as ExtensionContext["modelRegistry"];

  await refresh(registry);
  assert.deepEqual(available(registry), [seed, child]);
  provider = { ...provider };
  assert.deepEqual(available(registry), [seed]);
  live = [child, seed];
  await refresh(registry);
  authenticated = false;
  assert.deepEqual(available(registry), []);
});

test("child picker uses Pi's scope and accepts models during and after catalog refresh", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  await writeFile(file, JSON.stringify({ model: "fixture/child" }));
  initTheme("dark", false);
  const fixture = (id: string, reasoning = false) => ({ provider: "fixture", id, name: id, reasoning });
  const parent = fixture("parent");
  const child = fixture("child", true);
  const extra = fixture("extra", true);
  const models = [parent, child];
  const prompts: string[] = [];
  let menuVisits = 0;
  let refreshCount = 0;
  let hint: string[] | undefined;
  const pending = Promise.withResolvers<void>();
  const ctx = {
    mode: "tui",
    model: parent,
    scopedModels: models.map(model => ({ model })),
    modelRegistry: {
      getRegisteredProviderIds: () => ["fixture"],
      getRegisteredProviderConfig: () => ({ refreshModels() {} }),
      getProvider: () => ({ id: "fixture" }),
      getAll: () => models,
      getAvailable: () => [...models],
      find: (_provider: string, id: string) => models.find(m => m.id === id),
      getError: () => undefined,
      async refresh({ signal, providers }: { signal: AbortSignal; providers: string[] }) {
        if (!providers.includes("fixture")) return { aborted: false, errors: new Map() };
        if (++refreshCount === 1) {
          models.pop(); // Dynamic provider is temporarily missing while the picker still shows it.
          await pending.promise;
          if (!signal.aborted) models.push(child);
        } else {
          models.push(extra);
        }
        return { errors: new Map() };
      },
    },
    ui: {
      setWidget(_key: string, lines: string[] | undefined) { hint = lines; },
      select: (title: string) => assert.fail("Unexpected selection: " + title),
      async custom(factory: Parameters<ExtensionContext["ui"]["custom"]>[0],
        options: Parameters<ExtensionContext["ui"]["custom"]>[1]) {
        if (options?.blocked?.message === "Pi Child settings") {
          assert.equal(hint, undefined);
          if (++menuVisits > 4) return undefined;
          if (menuVisits % 2) return 1; // Model
          const menu = await factory({ terminal: { rows: 40 }, requestRender() {} } as Parameters<typeof factory>[0], plainTheme, undefined!, () => {});
          const screen = menu.render(100).join("\n");
          menu.dispose?.();
          prompts.push(/Thinking · \S+/.exec(screen)![0]);
          assert.match(screen, /→ low/, "never on off");
          assert.match(screen, /high +Deep reasoning/);
          assert.ok(configured(ctx, { ...defaults, model: "fixture/child", thinking: "high" }));
          pending.resolve();
          if (refreshCount === 1) await refresh(ctx.modelRegistry);
          return undefined;
        }
        let selected: unknown;
        const tui = { requestRender() {} } as Parameters<typeof factory>[0];
        const picker = await factory(tui, ctx.ui.theme, undefined!, id => { selected = id; });
        assert.ok(picker instanceof ModelSelectorComponent);
        if (refreshCount === 2) await refresh(ctx.modelRegistry);
        await new Promise(resolve => setImmediate(resolve));
        const screen = picker.render(100).join("\n");
        assert.match(screen, /Model Name: child/);
        assert.doesNotMatch(screen, /extra/);
        assert.match(hint?.[0] ?? "", /set the child model/);
        if (refreshCount === 2) {
          picker.handleInput("\t");
          picker.handleInput("extra");
        }
        picker.handleInput("\r");
        return selected;
      },
    },
  } as unknown as ExtensionCommandContext;

  await menu(noContext, ctx, () => assert.fail("cancelled"), () => []);
  assert.deepEqual(prompts, ["Thinking · fixture/child", "Thinking · fixture/extra"]);
});

function tuiMenu(steps: ((screen: () => string, key: (...data: string[]) => void) => void)[]) {
  const theme = plainTheme;
  const tui = { terminal: { rows: 70 }, requestRender() {} } as unknown as TUI;
  const ui = {
    theme, notify() {},
    async custom(factory: Parameters<ExtensionContext["ui"]["custom"]>[0]) {
      const step = steps.shift();
      assert.ok(step, "unexpected extra dialog");
      let result: unknown;
      let finished = false;
      const dialog = await factory(tui, theme, undefined!, value => {
        assert(!finished);
        finished = true;
        result = value;
      });
      const screen = () => dialog.render(75).map(stripTerminalSequences).join("\n");
      const key = (...data: string[]) => data.forEach(k => (dialog as Component).handleInput?.(k));
      try {
        step(screen, key);
        assert.ok(finished, "dialog must close");
      } finally {
        dialog.dispose?.();
      }
      return result;
    },
  };
  return { mode: "tui", ui } as unknown as ExtensionCommandContext;
}

test("scope switches persist only the preference and keep saved edits separate from live overrides", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  const original = { concurrency: 3, unrelated: true };
  await writeFile(file, JSON.stringify(original));
  const session = new SessionSettings();
  const changes: Settings[] = [];
  const open = (steps: Parameters<typeof tuiMenu>[0], input = "") => {
    const ctx = tuiMenu(steps);
    ctx.ui.input = async () => input;
    return menu(noContext, ctx, next => changes.push(next), () => [], undefined, undefined, undefined, session);
  };
  await open([
    (screen, key) => {
      assert.match(screen(), /→ Model/, "Enter must not switch the scope right away");
      key("k");
      assert.match(screen(), /→ Apply changes to +Saved settings/);
      assert.match(screen(), /Enter switch/);
      key("\r");
    },
    (screen, key) => {
      assert.match(screen(), /→ Apply changes to +This session only/);
      key("j", "j", "j", "j", "j");
      assert.match(screen(), /→ Max concurrent children/);
      key("\r");
    },
    (screen, key) => {
      assert.match(screen(), /→ Max concurrent children +2 +\(saved: 3\)/);
      key("\x1b");
    },
  ], "2");
  assert.deepEqual(changes.map(s => s.concurrency), [2]);
  const stored = await readFile(file, "utf8");
  assert.deepEqual(JSON.parse(stored), { ...original, settingsScope: "session" });
  const other = new SessionSettings();
  assert.equal((await loadSettings(other)).concurrency, 3);
  assert.ok(other.sessionOnly);
  const custom = { ...defaultView, completed: false };
  assert.ok(await saveView(defaultView, custom, new AbortController().signal, session));
  assert.equal(await readFile(file, "utf8"), stored);

  await open([
    (screen, key) => {
      assert.match(screen(), /Children list +Custom +\(saved: Default\)/);
      key("k", "\r");
    },
    (screen, key) => {
      assert.match(screen(), /Max concurrent children +3 +\(session: 2\)/);
      key("j", "j", "j", "j", "j", "j", "\r");
    },
    (_, key) => key("\x1b"),
  ], "12");
  assert.partialDeepStrictEqual(changes.at(-1), { concurrency: 2, launches: 12, view: custom });
  const saved = await loadSettings(other);
  assert.equal(other.sessionOnly, false);
  assert.equal(saved.concurrency, 3);
  assert.equal(saved.launches, 12);
  assert.equal(saved.view, undefined);

  await open([(_, key) => key("j", "j", "j", "j", "\r"), (_, key) => key("\x1b")], " ");
  assert.equal((await loadSettings(other)).concurrency, 3, "an empty answer keeps the number");
  await open([(_, key) => key("j", "j", "j", "j", "\r"), (_, key) => key("\x1b")], "4");
  assert.equal(changes.at(-1)?.concurrency, 4);
  assert.deepEqual(session.overrides, { view: custom });
});

test("explicit session values survive later saved changes even when the original values matched", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  const initial = { settingsScope: "session", concurrency: 3, agentInterface: "cli" };
  await writeFile(file, JSON.stringify(initial));
  const session = new SessionSettings();
  const choices = ["Agent interface", "CLI", "Max concurrent"];
  const ctx = { ui: {
    select(_title: string, rows: string[]) {
      const choice = choices.shift();
      return choice && rows.find(row => row.startsWith(choice));
    },
    async input() {
      await writeFile(file, JSON.stringify({ ...initial, concurrency: 8, agentInterface: "tools" }));
      return "3";
    },
  } } as unknown as ExtensionCommandContext;
  await menu(noContext, ctx, () => {}, () => [], undefined, undefined, undefined, session);
  assert.partialDeepStrictEqual(await loadSettings(session), { concurrency: 3, agentInterface: "cli" });
  assert.partialDeepStrictEqual(await loadSettings(), { concurrency: 8, agentInterface: "tools" });
});

test("session-only resets can mask saved stall settings without writing them", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  const source = JSON.stringify({ settingsScope: "session", stalls: { enabled: false } });
  await writeFile(file, source);
  const choices = ["Stall detection", "Restore defaults"];
  const ctx = { ui: {
    select(_title: string, rows: string[]) {
      const choice = choices.shift();
      return choice && rows.find(row => row.startsWith(choice));
    },
  } } as unknown as ExtensionCommandContext;
  const session = new SessionSettings();
  await menu(noContext, ctx, () => {}, () => [], undefined, undefined, undefined, session);
  const live = await loadSettings(session);
  assert.equal(live.stalls, undefined);
  assert.equal(await readFile(file, "utf8"), source);
});

test("guided Children list previews branch history and shares saved views with F3", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  await writeFile(file, JSON.stringify({ concurrency: 4, unrelated: true }));
  const tasks = [{ taskId: 2, state: "running" as const, name: "Check the UI. Then report." }];
  const history = [{ taskId: 1, state: "completed" as const, name: "Earlier request" }, ...tasks];
  const changes: unknown[] = [];
  const open = (...steps: Parameters<typeof tuiMenu>[0]) =>
    menu(noContext, tuiMenu(steps), next => changes.push(next.view), () => tasks, undefined, undefined, () => history);
  const choose = (screen: () => string, key: (...keys: string[]) => void) => {
    assert.match(screen(), /Children list +Default/);
    assert.match(screen(), /→ Show children +2 · 1 running/);
    assert.doesNotMatch(screen(), /Tasks this request/);
    assert.doesNotMatch(screen(), /Pi Context/);
    assert.match(screen(), /Agent interface +CLI/);
    for (let i = 0; i < 11; i++) key("j");
    assert.match(screen(), /→ Children list/);
    key("\r");
  };
  await open(choose, (screen, key) => {
    assert.match(screen(), /Earlier request/);
    key(" ");
    assert.match(screen(), /Preview  1\/2/);
    assert.doesNotMatch(screen(), /Earlier request/);
    key("\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B");
    assert.match(screen(), /Check the UI\. +\[ more \]/);
    assert.doesNotMatch(screen(), /Then report/);
    key("\x1b[D", "\x1b[D");
    assert.match(screen(), /Then report/);
    key("\r");
  }, (screen, key) => {
    assert.match(screen(), /→ Children list +Custom/);
    key("\x1b");
  });
  const custom = { ...defaultView, completed: false, prompt: "full" as const };
  assert.deepEqual(changes, [custom]);
  assert.equal(JSON.parse(await readFile(file, "utf8")).unrelated, true);
  assert.equal(await saveView(custom, defaultView, new AbortController().signal), true);
  await open(choose, (screen, key) => {
    assert.match(screen(), /Earlier request/);
    key(" ", "\x03");
  }, (_, key) => key("\x1b"));
  assert.deepEqual(changes, [custom]);
  assert.deepEqual((await loadSettings()).view, defaultView);
  const opened = await menu(noContext, tuiMenu([(_, key) => key("\r")]), () => assert.fail(), () => tasks, undefined, undefined, () => history);
  assert.equal(opened, "children");
});

test("Thinking starts on the saved level, and stall settings keep their place", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  await writeFile(file, JSON.stringify({ ...defaults, model: "fixture/large", thinking: "high" }));
  const open = async (model: object, input: string, ...steps: Parameters<typeof tuiMenu>[0]) => {
    const ctx = tuiMenu(steps);
    const titles: string[] = [];
    Object.assign(ctx.ui, { input: async (title: string) => { titles.push(title); return input; } });
    Object.assign(ctx, { modelRegistry: { getAvailable: () => [{ provider: "fixture", id: "large", ...model }] } });
    await menu(noContext, ctx, () => {}, () => []);
    return titles;
  };
  await open({ reasoning: true }, "", (_, key) => key("j", "\r"), (screen, key) => {
    assert.match(screen(), /→ high +Deep reasoning +\(current\)/);
    key("\r");
  }, (screen, key) => {
    assert.match(screen(), /→ Thinking +high/);
    key("\x1b");
  });
  await open({ reasoning: true, thinkingLevelMap: { high: null } }, "", (_, key) => key("j", "\r"), (screen, key) => {
    assert.doesNotMatch(screen(), /→ off|current/);
    assert.match(screen(), /fixture\/large does not support high\. Choose another level\./);
    key("\x1b");
  }, (_, key) => key("\x1b"));
  assert.equal((await loadSettings()).thinking, "high");
  for (const [map, title, first] of [[{}, "Thinking  ·  fixture/large  ·  now high", "high"],
    [{ high: null }, "Thinking  ·  fixture/large  ·  fixture/large does not support high.", "low"]] as const) {
    let opened = false;
    const ctx = { mode: "rpc", modelRegistry: { getAvailable: () => [{ provider: "fixture", id: "large", reasoning: true, thinkingLevelMap: map }] },
      ui: { select(name: string, rows: string[]) {
        if (!name.startsWith("Thinking")) return opened ? undefined : rows.find(row => row.startsWith("Thinking"));
        opened = true;
        assert.deepEqual([name, rows[0]], [title, first]);
      } } } as unknown as ExtensionCommandContext;
    await menu(noContext, ctx, () => {}, () => []);
    assert.ok(opened);
  }

  const titles = await open({}, "90", (_, key) => key("j", "j", "j", "j", "j", "j", "j", "\r"), (screen, key) => {
    assert.match(screen(), /Pi Child · Stall detection/);
    assert.equal(screen().match(/^ +(→ )?[A-Z][\w ]+?  +(On|\d+ s|\d+%) *$/gm)?.length, 15);
    for (let i = 0; i < 9; i++) key("j");
    assert.match(screen(), /→ Tool warning +60 s/);
    assert.match(screen(), /when a tool call takes this long\. 0 turns it off\.[\s\S]*Ctrl\+C back/);
    key("\r");
  }, (screen, key) => {
    assert.match(screen(), /→ Tool warning +90 s/);
    key("\x1b");
  }, (screen, key) => {
    assert.match(screen(), /→ Stall detection/);
    key("\x1b");
  });
  assert.deepEqual(titles, ["Tool warning (seconds)  ·  now 60  ·  0 turns it off"]);
});

test("Children list works without tasks and repair stays staged until explicitly saved", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  await writeFile(file, "{");
  const changes: unknown[] = [];
  let backup = "";
  for (const confirm of [false, true]) {
    await menu(noContext, tuiMenu([
      (screen, key) => {
        assert.match(screen(), /Repair mode/);
        assert.doesNotMatch(screen(), /Tasks this request/);
        assert.doesNotMatch(screen(), /→ Save repaired settings/);
        for (let i = 0; i < 9; i++) key("j");
        assert.match(screen(), /→ Children list/);
        key("\r");
      },
      (screen, key) => {
        assert.match(screen(), /No children yet/);
        key(" ", "\r");
      },
      (screen, key) => {
        assert.match(screen(), /Children list +Custom/);
        key("j");
        assert.match(screen(), /→ Save repaired settings/);
        const text = screen().replace(/\s+/g, "");
        assert.match(text, /resetseverythingtodefaults/);
        backup = join(agent, text.match(/keptas.+\/(pi-child\.json\.backup-[\dTZ-]+)\./)![1]);
        key(confirm ? "\r" : "\x1b");
      },
      (_, key) => key("\x1b"),
    ]), next => changes.push(next.view), () => []);
    if (!confirm) assert.equal(await readFile(file, "utf8"), "{");
  }
  assert.deepEqual(changes, [{ ...defaultView, completed: false }]);
  assert.deepEqual((await loadSettings()).view, changes[0]);
  assert.equal(await readFile(backup, "utf8"), "{");
});

test("view settings merge unrelated edits and reject conflicting, aborted and unsafe writes", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  const controller = new AbortController();
  const next = { ...defaultView, prompt: "twoLines" as const, completed: false };
  const { model, thinking, cost, saved: _saved, cancelled, ...legacy } = next;
  await writeFile(file, JSON.stringify({ view: legacy }));
  assert.deepEqual((await loadSettings()).view, next);
  const hidden = { ...next, model: false, thinking: false, cost: false, saved: false };
  assert.ok(await saveView(next, hidden, controller.signal));
  assert.deepEqual((await loadSettings()).view, hidden);
  for (const view of [null, [], {}, { ...next, prompt: "bad" }, { ...next, tokens: "false" },
    { ...next, model: "false" }, { ...next, thinking: null }, { ...next, cost: 0 }, { ...next, saved: null }]) {
    await writeFile(file, JSON.stringify({ view, concurrency: 4 }));
    assert.equal((await loadSettings()).view, undefined);
  }
  await writeFile(file, JSON.stringify({ concurrency: 4, bottomBar: defaultBar, other: 1 }));
  assert.ok(await saveView(defaultView, next, controller.signal));
  assert.deepEqual((await loadSettings()).view, next);
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.other, 1);
  assert.equal(saved.concurrency, 4);
  assert.deepEqual(saved.bottomBar, defaultBar);
  assert.equal(await saveView(defaultView, defaultView, controller.signal), false);
  controller.abort();
  assert.equal(await saveView(next, defaultView, controller.signal), false);
  assert.deepEqual((await loadSettings()).view, next);
  await rm(file);
  assert.ok(await saveView(defaultView, next, new AbortController().signal), "the view can be saved without a settings file");
  assert.deepEqual((await loadSettings()).view, next);
  await writeFile(file, "{");
  assert.equal(await saveView(defaultView, next, new AbortController().signal), false);
  assert.equal(await readFile(file, "utf8"), "{");
});

test("bottom bar preferences round trip and invalid layouts don't break other settings", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  const layout = defaultBar.filter(item => item.id !== "warnings").reverse();
  layout.splice(1, 0, { id: "warnings", format: "off" });
  const save = async (bottomBar: unknown) => {
    await writeFile(file, JSON.stringify({ bottomBar, concurrency: 7 }));
    const settings = await loadSettings();
    assert.equal(settings.concurrency, 7);
    return settings.bottomBar;
  };
  assert.deepEqual(await save(layout), layout);
  const previousBar = defaultBar.filter(item => item.id !== "saved");
  assert.deepEqual(await save(previousBar), defaultBar.map(item => item.id === "saved" ? { ...item, format: "off" } : item));
  assert.deepEqual(await save(defaultBar.filter(item => item.id !== "total")), defaultBar);
  const oldBar = layout.filter(item => item.id !== "warnings" && item.id !== "activity");
  for (const format of ["short", "long", "off"] as const) {
    const saved = oldBar.map(item => item.id === "elapsed" ? { ...item, format } : item);
    const after = saved.findIndex(item => item.id === "elapsed") + 1;
    assert.deepEqual(await save(saved), [{ id: "warnings", format: "short" }, ...saved.slice(0, after),
      { id: "activity", format: format === "off" ? "off" : "short" }, ...saved.slice(after)]);
  }
  const totalTime = { id: "totalTime", format: "off" };
  const previous = layout.filter(item => item.id !== "cost" && item.id !== "totalTime");
  const legacy = previous.filter(item => item.id !== "total");
  for (const format of ["short", "long", "off"] as const) {
    const cost = { id: "cost", format };
    const reordered = [{ ...totalTime, format }, ...previous, cost];
    assert.deepEqual(await save(reordered), reordered);
    const custom = previous.map(item => item.id === "total" ? { ...item, format } : item);
    assert.deepEqual(await save(custom), [...custom.slice(0, -1), cost, totalTime, custom.at(-1)]);
    assert.deepEqual(await save([cost, ...previous]), [cost, totalTime, ...previous]);
    const oldest = legacy.map(item => item.id === "indicator" ? { ...item, format } : item);
    assert.deepEqual(await save(oldest), [...oldest, { id: "total", format }, cost, totalTime]);
  }
  for (const invalid of [null, [], layout.slice(1), legacy.slice(0, -1), [layout[1], ...layout.slice(1)],
    [...layout, { id: "cost", format: "short" }], [...previous, { id: "cost", format: "invalid" }],
    [{ id: "unknown", format: "short" }, ...layout.slice(1)],
    [{ ...layout[0], format: "invalid" }, ...layout.slice(1)]]) {
    assert.equal(await save(invalid), undefined);
  }
});

test("roles are added, changed, made the default and removed in the menu", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  const original = { ...defaults, model: "fixture/large", thinking: "high" };
  await writeFile(file, JSON.stringify(original));
  const base = { provider: "fixture", api: "openai-completions", baseUrl: "http://localhost" };
  const models = [{ ...base, id: "large", reasoning: true }, { ...base, id: "plain", reasoning: false }];
  const warnings: string[] = [];
  const inputs = ["bad name", "opus", "opus"];
  let choices: string[] = [];
  const ctx = { mode: "rpc", modelRegistry: { getAvailable: () => models, getRegisteredProviderIds: () => [] }, ui: {
    select(_title: string, rows: string[]) {
      const choice = choices.shift();
      if (!choice) return;
      const row = rows.find(row => row.startsWith(choice));
      assert.ok(row, choice);
      return row;
    },
    input: () => inputs.shift(),
    notify: (message: string) => warnings.push(message),
  } } as unknown as ExtensionCommandContext;
  const events: Events = { emit: (channel, data) => {
    if (channel === "pi-context:presets-v1") (data as { reply(names: Promise<string[]>): void }).reply(Promise.resolve(["Default", "Review"]));
  } };
  const edit = async (...next: string[]) => {
    choices = next;
    await menu(events, ctx, () => {}, () => []);
    assert.deepEqual(choices, []);
    return loadSettings();
  };
  let settings = await edit("Roles", "Add", "Add", "fixture/plain", "off", "Review", "Add");
  assert.equal(warnings.length, 2, "invalid and duplicate names are refused");
  assert.deepEqual(settings.roles, { opus: { model: "fixture/plain", thinking: "off", contextPreset: "Review" } });
  assert.partialDeepStrictEqual(configured(ctx, childProfile(settings)), { model: "fixture/large", thinking: "high" });
  assert.partialDeepStrictEqual(configured(ctx, childProfile(settings, "opus")),
    { model: "fixture/plain", thinking: "off", contextPreset: "Review" });
  for (const name of ["constructor", "fixture/plain"]) assert.throws(() => childProfile(settings, name), /Unknown child role .* opus\./);
  settings = await edit("Roles", "opus", "Change model", "fixture/large", "low");
  settings = await edit("Roles", "opus", "Change Pi Context", "Default");
  assert.deepEqual(settings.roles, { opus: { model: "fixture/large", thinking: "low", contextPreset: "Default" } });
  settings = await edit("Default role", "opus");
  assert.partialDeepStrictEqual(childProfile(settings), { model: "fixture/large", thinking: "low", contextPreset: "Default" });
  await edit("Roles", "opus", "Remove");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), original);
});

test("role edits never leave a default role that doesn't exist", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  const role = { model: "fixture/plain", thinking: "off", contextPreset: "Gone" };
  const original = { ...defaults, roles: { scout: role, spare: role } };
  await writeFile(file, JSON.stringify(original));
  const warnings: string[] = [];
  let choices: string[] = [];
  let before = async () => {};
  const ctx = { mode: "rpc", modelRegistry: { getAvailable: () => [], getRegisteredProviderIds: () => [] }, ui: {
    async select(_title: string, rows: string[]) {
      const choice = choices.shift();
      if (!choices.length) await before();
      return choice && rows.find(row => row.startsWith(choice));
    },
    notify: (message: string) => warnings.push(message),
  } } as unknown as ExtensionCommandContext;
  const session = new SessionSettings();
  let live: Settings | undefined;
  const edit = (...next: string[]) => {
    choices = next;
    return menu(noContext, ctx, next => { live = next; }, () => [], undefined, undefined, undefined, session);
  };

  // Without Pi Context, an unusable preset can still be cleared.
  session.overrides = { roles: { own: role }, defaultRole: "own" };
  await edit("Roles", "spare", "Change Pi Context", "Default");
  assert.equal(live?.roles?.spare.contextPreset, "Default");
  assert.equal(live?.defaultRole, undefined, "a session default without its role is dropped");

  // Editing one saved role keeps this session's default.
  session.overrides = { defaultRole: "scout" };
  await edit("Roles", "spare", "Change Pi Context", "Default");
  assert.equal(live?.defaultRole, "scout");
  await edit("Roles", "scout", "Change Pi Context", "Default");
  assert.equal(live?.defaultRole, "scout");

  session.overrides = {};
  await edit("Default role", "scout");
  assert.equal(childProfile(live!).model, "fixture/plain");
  await edit("Default role", "No role");

  // Another session removes the role while this one makes it the default.
  before = () => writeFile(file, JSON.stringify({ ...original, roles: { spare: role } }));
  await edit("Default role", "scout");
  assert.match(warnings.join(), /changed while editing/);
  assert.equal((await loadSettings()).defaultRole, undefined);
});

test("saved named models become roles", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  await writeFile(file, JSON.stringify({ ...defaults, model: "a/large", thinking: "high", contextPreset: "Worker",
    models: { opus: { model: "b/tiny", thinking: "low" } } }));
  assert.partialDeepStrictEqual(childProfile(await loadSettings(), "opus"),
    { model: "b/tiny", thinking: "low", contextPreset: "Worker" });
});

test("a reload keeps session-only named models and drops a default role removed elsewhere", () => {
  const session = new SessionSettings();
  session.overrides = migrate({ models: { opus: { model: "b/tiny", thinking: "low" } }, defaultRole: "opus" });
  const saved: Settings = { ...defaults, model: "a/large", thinking: "high", contextPreset: "Worker" };
  assert.partialDeepStrictEqual(childProfile(session.effective(saved)), { model: "b/tiny", thinking: "low", contextPreset: "Worker" });
  session.overrides = { defaultRole: "gone", launches: 2 };
  assert.partialDeepStrictEqual(childProfile(session.effective(saved)), { model: "a/large", launches: 2 });
});

test("a session-only Light profile replaces the saved Standard one", () => {
  const session = new SessionSettings();
  session.overrides = migrate({ launches: 2, light: { model: "b/tiny", thinking: "low" } });
  const { model, thinking, contextPreset, launches } = session.effective(
    { ...defaults, model: "a/large", thinking: "high", contextPreset: "Worker" });
  assert.deepEqual([model, thinking, contextPreset, launches], ["b/tiny", "low", undefined, 2]);
});

test("a missing default role warns but keeps the settings menu open", async t => {
  const file = join(agent, "pi-child.json");
  t.after(() => rm(file, { force: true }));
  await writeFile(file, JSON.stringify({ ...defaults, defaultRole: "gone" }));
  const warnings: string[] = [];
  const choices = ["Max concurrent", "Max launches"];
  const ctx = { hasUI: true, sessionManager: {}, ui: {
    notify: (message: string) => warnings.push(message),
    input: () => "7",
    select(_title: string, items: string[]) {
      const choice = choices.shift();
      return choice && items.find(item => item.startsWith(choice));
    },
  } } as unknown as ExtensionCommandContext;
  const handlers: Record<string, Function> = {};
  let open!: Function;
  registerParent({
    events: noContext,
    on(name: string, fn: Function) { handlers[name] = fn; },
    registerCommand(_name: string, command: { handler: Function }) { open = command.handler; },
  } as unknown as ExtensionAPI);
  await handlers.session_start({ reason: "startup" }, ctx);
  await open("", ctx);
  assert.equal(warnings.length, 3);
  for (const warning of warnings) assert.match(warning, /Unknown child role "gone"/);
  assert.partialDeepStrictEqual(JSON.parse(await readFile(file, "utf8")), { concurrency: 7, launches: 7 });
});
