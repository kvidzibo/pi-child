import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  FooterComponent, initTheme, type ExtensionUIContext, type ExtensionWidgetOptions, type TerminalInputHandler,
} from "@earendil-works/pi-coding-agent";
import {
  Container, hyperlink, ScrollView, stripTerminalSequences, truncateToWidth, TuiAltScreen, visibleWidth, VStack,
  type Component, type TUI,
} from "@earendil-works/pi-tui";
import type { BarItem } from "../src/bar.ts";
import { Manager } from "../src/manager.ts";
import { statusMark } from "../src/overview.ts";
import { footer } from "../src/status.ts";
import { defaultView, type View } from "../src/view.ts";

const width = 100;
const before = "進捗状況";
const after = "隣の状態 #1 0:00";
const escape = "\x1b", f2 = "\x1bOQ", enter = "\r", down = "\x1b[B", up = "\x1b[A", right = "\x1b[C", left = "\x1b[D";

type Widget = Component & { dispose?(): void };
type WidgetFactory = (tui: TUI, theme: ExtensionUIContext["theme"]) => Widget;

const f3 = "\x1bOR", f4 = "\x1bOS";
// Dialogs close and save asynchronously.
const settle = () => new Promise(resolve => setImmediate(resolve));
function setup(t: TestContext, existingHandler?: Component["handleMouse"], view = defaultView,
  save: NonNullable<Parameters<typeof footer>[4]> = async () => true, screen?: TuiAltScreen) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const statuses = new Map([["pi-context", `\x1b[36m${before}\x1b[39m`], ["zz-neighbor", after]]);
  const originalStatuses = new Map(statuses);
  const above = new Container();
  const editor = new Container();
  const prompt = Object.assign(new Container(), { getText: (): string => "", onSubmit() {}, isShowingAutocomplete: (): boolean => false });
  editor.addChild(prompt);
  const below = new Container();
  const bottom = new Container();
  initTheme("dark", false);
  const builtin = new FooterComponent({
    state: {}, sessionManager: {
      getEntryCount: () => 0, getSessionId: () => "test", getLeafId: () => null,
      getEntries: () => [], getCwd: () => "/test", getSessionName: () => undefined,
    }, getContextUsage: () => undefined,
  } as unknown as ConstructorParameters<typeof FooterComponent>[0], {
    getGitBranch: () => null, getAvailableProviderCount: () => 0,
    getExtensionStatuses: () => statuses, onBranchChange: () => () => {},
  }) as FooterComponent & Component;
  if (existingHandler) builtin.handleMouse = existingHandler;
  bottom.addChild(builtin);
  const originalMouse = bottom.handleMouse;
  const tui = Object.assign(new Container(), {
    children: [above, editor, below, bottom],
    mode: "fullscreen" as const,
    terminal: { columns: width, rows: 30 },
    requestRender() {},
    hasOverlay: (): boolean => false,
  });
  if (screen) screen.children.push(new Container(), ...tui.children);
  const widgets = new Map<string, { component: Widget; parent: Container }>();
  const listeners = new Set<TerminalInputHandler>();
  const theme = {
    bg: (color: string, value: string) => `\x1b[${color === "selectedBg" ? 44 : 41}m${value}\x1b[49m`,
    bold: (value: string) => `\x1b[1m${value}\x1b[22m`,
    fg: (_color: string, value: string) => `\x1b[35m${value}\x1b[39m`,
  } as ExtensionUIContext["theme"];
  const notifications: string[] = [];
  let dialog: (Component & { dispose?(): void }) | undefined;
  const ui = {
    theme,
    notify(message: string) { notifications.push(message); },
    setStatus: t.mock.fn((key: string, value?: string) => {
      if (value === undefined) statuses.delete(key);
      else statuses.set(key, value);
    }),
    setWidget(key: string, content: string[] | WidgetFactory | undefined, options?: ExtensionWidgetOptions) {
      const previous = widgets.get(key);
      if (previous) {
        previous.component.dispose?.();
        previous.parent.removeChild(previous.component);
        widgets.delete(key);
      }
      if (content !== undefined) {
        assert(typeof content === "function", "expected a widget factory");
        const parent = options?.placement === "belowEditor" ? below : above;
        const component = content(screen ?? tui as unknown as TUI, theme);
        parent.addChild(component);
        widgets.set(key, { component, parent });
      }
    },
    // Pi puts a dialog in the place of the prompt.
    custom<T>(factory: (tui: TUI, theme: ExtensionUIContext["theme"], keys: never, done: (value: T) => void) => Component) {
      return new Promise<T>(resolve => {
        const opened = factory(screen ?? tui as unknown as TUI, theme, undefined as never, value => {
          if (dialog !== opened) return;
          dialog = undefined;
          editor.clear();
          editor.addChild(prompt);
          opened.dispose?.();
          resolve(value);
        }) as NonNullable<typeof dialog>;
        dialog = opened;
        editor.clear();
        editor.addChild(opened);
      });
    },
    onTerminalInput(listener: TerminalInputHandler) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  } satisfies Pick<ExtensionUIContext, "theme" | "notify" | "setStatus" | "setWidget" | "onTerminalInput"> & { custom: unknown };
  const manager = new Manager<void | { text: string }>({ concurrency: 1, launches: 8, timeoutMinutes: 10 }, () => bar.paint());
  const bar = footer(ui as unknown as ExtensionUIContext, manager, undefined, view, save);
  let cleared = false;
  function clear() {
    if (!cleared) bar.clear();
    cleared = true;
  }
  t.after(clear);

  function click(label: string, offset = 0, type: "click" | "press" = "click", columns = width) {
    const lines = bottom.render(columns).map(stripTerminalSequences);
    const y = lines.findIndex(line => line.includes(label));
    assert.notEqual(y, -1, `footer should display ${label}`);
    const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(label))) + offset;
    return bottom.handleMouse({
      type, button: "left", x, y, screenX: x, screenY: y + 20,
      width: columns, height: lines.length, shift: false, alt: false, ctrl: false, clickCount: 1,
    });
  }
  const shown = () => dialog ?? above;
  return {
    tui, ui: ui as unknown as ExtensionUIContext, prompt, editor, above, below, bottom, builtin, originalMouse, manager, bar, click, clear,
    listeners, statuses, originalStatuses, notifications, writes: () => ui.setStatus.mock.callCount(),
    advance(ms: number) {
      now += ms;
      bar.paint();
    },
    // The list, or the dialog that took its place.
    overview: (columns = width) => shown().render(columns).map(stripTerminalSequences),
    wheel: (wheelDelta: number, y = 3) => shown().handleMouse!({ type: "wheel", wheelDelta, button: "none", x: 1, y, screenX: 1, screenY: y,
      width, height: 20, shift: false, alt: false, ctrl: false }),
    target(label: string, columns = width, occurrence = 0) {
      const component = shown();
      const lines = component.render(columns).map(stripTerminalSequences);
      const y = lines.findIndex(line => line.includes(label) && occurrence-- === 0);
      assert.notEqual(y, -1, `overview should display ${label}`);
      const start = visibleWidth(lines[y].slice(0, lines[y].indexOf(label)));
      return (type: "press" | "click", offset = 0) => component.handleMouse!({
        type, button: "left", x: start + offset, y, screenX: start + offset, screenY: y + 10,
        width: columns, height: lines.length, shift: false, alt: false, ctrl: false, clickCount: 1,
      })?.handled;
    },
    input(data: string) {
      if ([...listeners].some(listener => listener(data)?.consume)) return true;
      const focused = dialog;
      focused?.handleInput?.(data);
      return !!focused;
    },
    submit(name: string, signal?: AbortSignal) {
      const gate = Promise.withResolvers<void>();
      const id = manager.submit(name, signal, () => gate.promise);
      return { ...gate, id, result: manager.tasks.find(task => task.taskId === id)!.result! };
    },
  };
}

test("F3 previews filters, saves on Enter, and leaves real counts and actions intact", async t => {
  const writes: View[] = [];
  const { manager, tui, submit, click, overview, input, statuses, target } = setup(t, undefined, defaultView,
    async (_, next) => { writes.push(next); return true; });
  tui.terminal.rows = 79;
  const done = submit("Earlier request");
  done.resolve();
  await done.result;
  const active = submit("Investigate. Compare timing.");
  submit("Awaiting resources");
  const bar = statuses.get("pi-workers");
  click("0:00");
  const original = overview();
  assert.match(original[1], /F3  view/);
  input(f3);
  input(right);
  assert.match(overview()[1], /Preview  2\/3/);
  assert.doesNotMatch(overview().join("\n"), /Earlier request/);
  input(escape);
  await settle();
  assert.deepEqual(overview(), original);
  assert.deepEqual(writes, []);
  function press(label: string, occurrence = 0) {
    const hit = target(label, 78, occurrence);
    assert.equal(hit("press"), true);
    assert.equal(hit("click"), true);
  }
  press("[ more ]");
  assert.match(overview(78).join("\n"), /Compare timing/);
  press("F3  view");
  press("Hide");
  press("2 lines");
  press("Lead");
  assert.doesNotMatch(overview(78).join("\n"), /Compare timing/);
  input(f2);
  assert.equal(manager.tasks.find(task => task.taskId === active.id)?.wrapRequested, undefined);
  input(enter);
  await settle();
  assert.deepEqual(writes, [{ ...defaultView, completed: false }]);
  assert.equal(statuses.get("pi-workers"), bar);
  assert.match(overview()[1], /Children  2\/3/);
  press("[ more ]");
  assert.match(overview(78).join("\n"), /Compare timing/);
  press("[ less ]");
  assert.doesNotMatch(overview(78).join("\n"), /Compare timing/);
  input(f4);
  assert.match(overview(78).join("\n"), /Compare timing/);
  input(f4);
  input(f3);
  input("r");
  input(enter);
  await settle();
  assert.deepEqual(writes[1], defaultView);
  assert.match(overview().join("\n"), /Earlier request/);
});

test("a leading Running meter opens the list before launch and after the last child finishes", async t => {
  const { bar, submit, click, overview } = setup(t);
  bar.setBar([{ id: "running", format: "short" }]);
  assert.equal(click("▫")?.handled, true);
  assert.match(overview().join("\n"), /No children yet/);
  const child = submit("First child");
  assert.match(overview().join("\n"), /First child/);
  child.resolve();
  await child.result;
  assert.match(overview().join("\n"), /First child/);
  click("▫");
  assert.deepEqual(overview(), []);
  click("▫");
  assert.match(overview().join("\n"), /First child/);
});

test("F3 keeps its draft and owns Enter and Esc after the footer disappears", async t => {
  const writes: View[] = [];
  const { bar, submit, click, input, overview, statuses } = setup(t, undefined, defaultView,
    async (_, next) => { writes.push(next); return true; });
  bar.setBar([{ id: "queued", format: "short" }, { id: "running", format: "short" }]);

  for (const key of [escape, enter]) {
    const child = submit("Last running child");
    click("🤖");
    assert.match(overview()[1], key === escape ? /Children  1 / : /Children  2 /);
    assert.equal(input(f3), true);
    assert.equal(input(right), true); // Hide completed children.
    child.resolve();
    await child.result;
    assert.equal(statuses.has("pi-workers"), false);
    assert.match(overview()[1], /Preview  0\//);
    assert.match(overview().join("\n"), /No matching children/);
    assert.equal(input(key), true, "the parent prompt must not receive the key");
    if (key === enter) {
      bar.paint();
    }
    await settle();
    assert.deepEqual(writes, key === escape ? [] : [{ ...defaultView, completed: false }]);
    assert.deepEqual(overview(), []);
    assert.equal(input(enter), false);
  }

  const next = submit("Next child");
  click("🤖");
  assert.match(overview()[1], /Children  1\/3/);
  next.resolve();
  await next.result;
  assert.deepEqual(overview(), [], "a plain overview still closes with the footer");
});

test("a failed F3 save still reports the conflict if the footer vanishes while saving", async t => {
  const pending = Promise.withResolvers<boolean>();
  const { bar, submit, click, input, overview, notifications } = setup(t, undefined, defaultView, () => pending.promise);
  bar.setBar([{ id: "queued", format: "short" }, { id: "running", format: "short" }]);
  const child = submit("Finishing");
  click("🤖");
  for (const key of [f3, right]) assert.equal(input(key), true);
  child.resolve();
  await child.result;
  assert.equal(input(enter), true);
  await settle();
  assert.match(overview()[2], /Saving/);
  assert.equal(input(enter), true, "never send the prompt while saving");
  pending.resolve(false);
  await settle();
  assert.deepEqual(overview(), []);
  assert.match(notifications[0], /Settings changed/);
});

test("a completed-only branch can be emptied and restored by keyboard without touching the footer", async t => {
  const { submit, input, overview, click, statuses, tui } = setup(t);
  tui.terminal.rows = 79;
  const done = submit("Already done");
  done.resolve();
  await done.result;
  const footer = statuses.get("pi-workers");
  click("0:00");
  for (const key of [f3, " ", enter]) assert.equal(input(key), true);
  await settle();
  assert.match(overview()[1], /Children  0\/1/);
  assert.match(overview().join("\n"), /No matching children/);
  assert.equal(statuses.get("pi-workers"), footer);
  for (const reset of ["r", "R"]) {
    input(f3);
    input(reset);
    assert.match(overview()[1], /Preview  1 /);
    assert.match(overview().join("\n"), /Already done/);
    input(escape);
    await settle();
    assert.match(overview()[1], /Children  0\/1/);
  }
});

test("hidden details never suppress warnings, controls or kill confirmation", t => {
  const { manager, overview, tui, click, submit, input, advance } = setup(t, undefined, {
    ...defaultView, elapsed: false, activity: false, context: false, toolCalls: false, tokens: false, queued: false,
  });
  tui.terminal.rows = 70;
  manager.configure({ ...manager.limits, concurrency: 2 });
  submit("Investigate");
  submit("Inspect");
  submit("Hidden");
  const [first, second] = manager.tasks;
  first.activity = { label: "bash", since: 0, warning: true, timeoutMinutes: 10 };
  second.activity = { ...first.activity, label: "Thinking", warning: false };
  second.context = { tokens: 100, contextWindow: 1000 };
  advance(0);
  click("⚠");
  const text = overview().join("\n");
  assert.match(text, /0:00\/10m  ·  ⚠ bash 0:00/);
  assert.match(text, /#2  ● running +\[ Ask to wrap up \]/);
  assert.doesNotMatch(text, /Thinking|tool calls|ctx|Hidden/);
  for (const key of [f2, enter, enter]) input(key);
  input(f3);
  assert.match(overview().join("\n"), /Kill #1 now/);
  input(enter);
  assert.equal(first.killed, undefined);
});

test("editor and two-line previews stay bounded on resize and page without surrendering keys", async t => {
  const { tui, input, overview, click, submit, editor } = setup(t, undefined, { ...defaultView, prompt: "twoLines" });
  submit("\n\nTrace tests.\n" + "界🔎".repeat(100) + "\nThe end.");
  for (let i = 0; i < 6; i++) submit("queued " + i);
  click("0:00");
  const list = overview(78);
  assert.match(list.join("\n"), /Trace tests\.\n.*…  \[ more \]/);
  assert.doesNotMatch(list.join("\n"), /The end/);
  input(f4);
  assert.match(overview(142).join("\n"), /The end/);
  input(f3);
  for (const rows of [12, 30, 79]) {
    tui.terminal.rows = rows;
    for (const cols of [1, 2, 4, 11, 25, 38, 53, 78, 142, 283]) {
      const lines = editor.render(cols);
      assert.ok(lines.length <= rows / 2 + 1);
      assert.ok(lines.every(line => visibleWidth(line) <= cols), "overflow at " + cols);
    }
  }
  tui.terminal.rows = 30;
  const first = overview();
  assert.equal(input("\x1b[6~"), true);
  assert.notDeepEqual(overview(), first);
  assert.equal(input("\x1b[5~"), true);
  assert.deepEqual(overview(), first);
  input(escape);
  await settle();
  assert.match(overview(142).join("\n"), /The end/);
});

test("conflicting saves revert, and a pending save is isolated and aborted on disposal", async t => {
  const pending = Promise.withResolvers<boolean>();
  const signals: AbortSignal[] = [];
  const { input, click, submit, overview, clear } = setup(t, undefined, defaultView,
    async (_, __, signal) => { signals.push(signal); return signals.length === 1 ? false : pending.promise; });
  submit("task");
  click("0:00");
  for (const key of [f3, right, enter]) input(key);
  await settle();
  assert.match(overview()[2], /Settings changed/);
  for (const key of [f3, right, enter]) input(key);
  await settle();
  for (const key of [enter, f3, escape]) assert.equal(input(key), true);
  assert.match(overview()[2], /Saving/);
  assert.equal(signals.length, 2);
  clear();
  assert.ok(signals[1].aborted);
  pending.resolve(true);
  await pending.promise;
});

function childRows(lines: string[]) {
  return lines.slice(3).join("\n").split(/\n ─+\n/).map(row => row.trim().replace(/\s+/g, " "));
}

test("every Pi Child status cell toggles the overview, but adjacent spaces do not", async t => {
  const { submit, click, overview, statuses } = setup(t);
  const start = visibleWidth(before) + 1;
  function checkStatus() {
    const end = start + visibleWidth(statuses.get("pi-workers")!);
    assert.notEqual(click(before, start - 1)?.handled, true);
    assert.notEqual(click(before, end)?.handled, true);
    for (let x = start; x < end; x++) {
      assert.notEqual(click(before, x, "press")?.handled, true);
      assert.deepEqual(overview(), []);
      assert.equal(click(before, x)?.handled, true);
      assert.ok(overview().length);
      click(before, x);
      assert.deepEqual(overview(), []);
    }
  }
  checkStatus();
  const done = submit("done");
  checkStatus();
  done.resolve();
  await done.result;
  const failed = submit("failed");
  failed.reject(new Error("failed"));
  await failed.result;
  checkStatus();
  submit("running");
  submit("queued");
  checkStatus();
});

test("the widget opens above the editor from the timer or its ID, not neighboring statuses", t => {
  const { above, below, overview, submit, click } = setup(t);
  assert.equal(above.children.length, 1);
  assert.equal(below.children.length, 0);
  assert.deepEqual(overview(), []);

  const { id } = submit("active child");
  submit("queued child");
  const timer = `#${id} 0:00`;
  assert.notEqual(click(before, visibleWidth(before) - 1)?.handled, true);
  assert.notEqual(click(after)?.handled, true);
  assert.notEqual(click(after, visibleWidth("隣の状態 "))?.handled, true, "neighbor's timer is inert");
  assert.deepEqual(overview(), []);

  assert.notEqual(click(after, 0, "press")?.handled, true);
  assert.notEqual(click(timer, 0, "press")?.handled, true);
  assert.deepEqual(overview(), [], "press alone does not toggle");
  assert.equal(click(timer)?.handled, true, "click on the task ID");
  const text = overview().join("\n");
  assert.match(overview()[1], /^\s*Children  2\b/);
  assert.deepEqual(childRows(overview()), ["#1 ● running · 0:00 · 0 tool calls [ Ask to wrap up ] active child", "#2 ○ queued queued child"]);

  assert.notEqual(click(timer, visibleWidth(timer) - 1, "press")?.handled, true);
  assert.equal(overview().join("\n"), text);
  assert.equal(click(timer, visibleWidth(timer) - 1)?.handled, true, "click on the final timer digit");
  assert.deepEqual(overview(), []);
});

test("fullscreen meter drags select text and rapid clicks still toggle the overview", t => {
  let send!: (data: string) => void;
  let copied = "";
  const screen = new TuiAltScreen({
    columns: width, rows: 30, start(input) { send = input; }, kittyProtocolActive: false,
    write() {}, hideCursor() {}, showCursor() {}, stop() {}, async drainInput() {}, moveBy() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  }, false, undefined, { copyOnSelect: true, async copySelection(text) { copied = text; return true; } });
  const { manager, bar, overview } = setup(t, undefined, undefined, undefined, screen);
  manager.configure({ ...manager.limits, concurrency: 5 });
  bar.setBar(shortMeterBar);
  const [document, ...dock] = screen.children;
  screen.setLayoutRoot(new VStack([{ component: new ScrollView(document, { primary: true }), basis: 0, grow: 1 }, ...dock]));
  screen.start();
  t.after(() => screen.stop());

  function gesture(drag: boolean) {
    screen.renderNow();
    const row = stripTerminalSequences(screen.getScreenLines().at(-1)!);
    assert.ok(row.includes(idleFive));
    const x = visibleWidth(row.slice(0, row.indexOf("▫"))) + 1;
    send(`\x1b[<0;${x};30M`);
    if (drag) send(`\x1b[<32;${x + 8};30M`);
    send(`\x1b[<0;${drag ? x + 8 : x};30m`);
  }
  gesture(true);
  assert.equal(copied, idleFive.slice(1));
  assert.deepEqual(overview(), []);
  gesture(false);
  assert.match(overview().join("\n"), /No children yet/);
  gesture(false);
  assert.deepEqual(overview(), []);
  gesture(false);
  copied = "";
  gesture(true);
  assert.equal(copied, idleFive.slice(1));
  assert.match(overview().join("\n"), /No children yet/);
});

test("fullscreen output clicks stay inside the list; outside clicks dismiss it without stealing the click", async t => {
  let send!: (data: string) => void;
  const openUrl = t.mock.fn();
  const screen = new TuiAltScreen({
    columns: width, rows: 30, start(input) { send = input; }, kittyProtocolActive: false,
    write() {}, hideCursor() {}, showCursor() {}, stop() {}, async drainInput() {}, moveBy() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  }, false, undefined, { copyOnSelect: false, openUrl });
  const { manager, submit, prompt, above, overview, input } = setup(t, undefined, undefined, undefined, screen);
  const [document, ...dock] = screen.children;
  document.render = () => ["Transcript", hyperlink("Example", "https://example.com")];
  const editorClick = t.mock.fn(() => ({ handled: true }));
  prompt.addChild({
    render: () => ["Editor"], invalidate() {},
    handleMouse: event => event.type === "click" ? editorClick() : undefined,
  });
  const widgetClick = t.mock.fn(() => ({ handled: true }));
  above.addChild({
    render: () => ["Other widget"], invalidate() {},
    handleMouse: event => event.type === "click" ? widgetClick() : { handled: true },
  });
  const scroll = new ScrollView(document, { primary: true });
  screen.setLayoutRoot(new VStack([{ component: scroll, basis: 0, grow: 1 }, ...dock]));
  screen.start();
  t.after(() => screen.stop());
  manager.submit("Finished child", undefined, async () => ({ text: "Report body" }));
  await manager.collect(true);
  submit("active child");
  function hit(label: string, button = 0) {
    screen.renderNow();
    const lines = screen.getScreenLines().map(stripTerminalSequences);
    const y = lines.findIndex(line => label ? line.includes(label) : !line.trim());
    assert.notEqual(y, -1, label);
    const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(label)));
    const report = `\x1b[<${button};${x + 1};${y + 1}`;
    send(report + "M");
    if (button < 64) send(report + "m");
  }
  for (const outside of ["Transcript", "Example", "", "Editor", "Other widget", before]) {
    hit("🤖");
    hit("active child");
    hit("Transcript", 65);
    assert.match(overview().join("\n"), /active child/);
    hit(outside);
    assert.deepEqual(overview(), ["Other widget"], outside || "empty transcript space");
    assert.equal(input(escape), false);
    assert.equal(scroll.handleMouse, Container.prototype.handleMouse);
  }
  assert.equal(openUrl.mock.callCount(), 1);
  assert.equal(editorClick.mock.callCount(), 1);
  assert.equal(widgetClick.mock.callCount(), 1);
  hit("🤖");
  hit("[ read report ]");
  hit("Report body");
  hit("Transcript");
  assert.match(overview().join("\n"), /1 of 1[\s\S]*Report body/, "clicks elsewhere keep the report open");
  input(escape);
  await settle();
  assert.match(overview().join("\n"), /active child/);
  screen.renderNow();
  // Dragging a text selection back to its starting cell isn't a click.
  for (const point of ["0;1;1M", "32;3;1M", "32;1;1M", "0;1;1m"]) send("\x1b[<" + point);
  assert.match(overview().join("\n"), /active child/);
  assert.equal(input(f3), true);
  hit("Transcript");
  assert.match(overview().join("\n"), /Preview/);
  assert.equal(input(escape), true);
  await settle();
  hit("🤖");
  assert.deepEqual(overview(), ["Other widget"]);
});

test("a warning leads the overview and distinguishes phase time from total runtime", t => {
  const { manager, submit, click, overview, advance, above } = setup(t);
  manager.configure({ ...manager.limits, concurrency: 2 });
  submit("first");
  submit("second");
  const [first, second] = manager.tasks;
  first.activity = { label: "Model response", since: 4000, warning: false, timeoutMinutes: 10 };
  second.activity = { label: "Tool: 界", since: 15_000, warning: true, timeoutMinutes: 8 };
  advance(80_000);
  assert.deepEqual(overview(), []);
  assert.equal(click("⚠ #2", 0, "click", 18)?.handled, true, "warning stays clickable in a clipped footer");
  const controls = overview(142).filter(line => line.includes("[ Ask to wrap up ]"));
  assert.equal(controls.length, 2);
  assert.equal(visibleWidth(controls[0]), visibleWidth(controls[1]), "actions align across warning and normal phases");
  assert.deepEqual(childRows(overview()), [
    "#2 ● running · 1:20/8m · ⚠ Tool: 界 1:05 · 0 tool calls [ Ask to wrap up ] second",
    "#1 ● running · 1:20 · Model response 1:16 · 0 tool calls [ Ask to wrap up ] first",
  ]);
  for (const columns of [16, 29, 46, 50]) {
    const lines = above.render(columns);
    assert.ok(lines.every(line => visibleWidth(line) <= columns));
    assert.match(lines.map(stripTerminalSequences).join(" ").replace(/\s+/g, " "), /⚠ Tool: 界 1:05/);
  }
  second.activity = { ...second.activity, label: "Retry", since: 80_000, warning: false };
  advance(2000);
  assert.deepEqual(childRows(overview()), [
    "#1 ● running · 1:22 · Model response 1:18 · 0 tool calls [ Ask to wrap up ] first",
    "#2 ● running · 1:22 · Retry 0:02 · 0 tool calls [ Ask to wrap up ] second",
  ]);
});

test("full prompts wrap and preserve blank lines and indentation", t => {
  const { submit, click, overview } = setup(t, undefined, { ...defaultView, prompt: "full" });
  submit("first\r\n\n  indented\n" + "界".repeat(100) + "\nlast");
  click("0:00");
  const lines = overview().slice(3);
  assert.equal(lines[0], " #1  ● running  ·  0:00                           ·    0 tool calls    [ Ask to wrap up ]");
  assert.equal(lines[1], " first");
  assert.equal(lines[2].trim(), "");
  assert.equal(lines[3], "   indented");
  assert.equal(lines[4], " " + "界".repeat(49));
  assert.equal(lines.slice(4, -1).map(line => line.trim()).join(""), "界".repeat(100));
  assert.equal(lines.at(-1)?.trim(), "last");
});

test("wide child status rows expand the list only as needed and keep actions clickable", t => {
  const { manager, submit, click, overview, target } = setup(t);
  submit("x".repeat(160));
  submit("next");
  const task = manager.tasks[0];
  task.activity = { label: "Tool: run_integration_tests_with_coverage", since: 0, warning: false, timeoutMinutes: 10 };
  task.context = { tokens: 43600, contextWindow: 128000 };
  task.cost = 1.284;
  click("0:00");
  const wide = overview(220);
  assert.match(wide[3], /running .*≈\$1\.284 .*Tool: .*ctx .*0 tool calls +\[ Ask to wrap up \]$/);
  const end = visibleWidth(wide[3]);
  assert.ok(end > 141 && end < 219);
  assert.equal(visibleWidth(wide[1]), end);
  assert.equal(wide[4], " " + "x".repeat(140));
  assert.equal(wide[6], " " + "─".repeat(end - 1));
  assert.equal(overview(end + 1)[3], wide[3], "exact fit with both insets");
  const narrow = overview(end);
  assert.ok(narrow.every(line => visibleWidth(line) <= end));
  assert.match(narrow[4], /0 tool calls +\[ Ask to wrap up \]$/);
  const ask = "[ Ask to wrap up ]";
  const hit = target(ask, 220);
  assert.ok(hit("press", ask.length - 1) && hit("click", ask.length - 1));
  assert.equal(task.wrapRequested, true);
});

test("running slots stay clickable next to neighboring statuses when the price no longer fits", async t => {
  const { manager, click, overview, bottom } = setup(t);
  manager.configure({ ...manager.limits, concurrency: 2 });
  const gate = Promise.withResolvers<void>();
  for (const name of ["a", "b"]) {
    manager.submit(name, undefined, async (_, _record, report) => {
      report(undefined, { cost: 0.15 });
      await gate.promise;
    });
  }
  await Promise.resolve();
  const line = (width: number) => stripTerminalSequences(bottom.render(width)[2]);
  assert.match(line(120), /≈\$0\.300/);
  const columns = visibleWidth(`${before} 🤖🤖 🤖 2 #1 0:00 ${after}`);
  overview(columns + 4);
  assert.match(line(columns + 4), /≈\$0\.300/, "keep a complete price when only later fields clip");
  overview(columns);
  assert.doesNotMatch(line(columns), /\$/);
  assert.ok(line(columns).includes("🤖🤖 🤖 2 #1 0:00"));
  assert.ok(line(columns).endsWith(after));
  assert.ok(click("🤖🤖", 3, "click", columns)?.handled);
  assert.ok(overview(columns).length);
  gate.resolve();
  await manager.collect(true);
});

test("cost remains clickable and compacts around other footer statuses on resize", async t => {
  const { manager, click, overview, bottom, statuses } = setup(t);
  manager.submit("estimate", undefined, async (_, record) => {
    record(Promise.resolve({ cost: 1.284 }));
  });
  await manager.collect(true);
  const line = (width: number) => stripTerminalSequences(bottom.render(width)[2]);
  const full = line(120);
  assert.match(full, /🤖 1\u00a0{2}≈\$1\.284/);
  const columns = visibleWidth(full) - 3;
  overview(columns);
  assert.match(line(columns), /🤖 1 ≈\$1\.284 0:00 ✔ 1/);
  assert.ok(line(columns).endsWith(after));
  click("$1.284", 5, "click", columns);
  assert.match(overview(columns).join(" "), /estimate/);
  click("$1.284", 0, "click", columns);
  overview(columns - 12);
  assert.doesNotMatch(line(columns - 12), /\$/, "never display a truncated price");
  statuses.set("pi-context", before.repeat(3));
  assert.deepEqual(overview(120), []);
  assert.match(line(120), /🤖 1\u00a0{2}≈\$1\.284/);
});

const shortMeterBar: BarItem[] = (["running", "total", "cost", "elapsed", "activity", "warnings"] as const)
  .map(id => ({ id, format: "short" }));
const nbsp = "\u00a0";
const idleFive = (nbsp + "▫").repeat(5);

test("short footer budgets from the rendered context at 66 and 50 columns, without repainting in a loop", async t => {
  const { manager, bar, click, overview, builtin, bottom, statuses, writes, advance } = setup(t);
  statuses.delete("zz-neighbor");
  const original = builtin.render.bind(builtin);
  builtin.render = columns => {
    // A settings-style footer compacts context for the actual pane width, uses
    // wider dividers, and may wrap the session ID to an extra row.
    const context = "進".repeat(columns >= 100 ? 25 : columns >= 66 ? 16 : 12) + (columns >= 66 && columns < 100 ? "!" : "");
    const separator = " │ ";
    const own = statuses.get("pi-workers")!.replace(/ +/g, " ").trim();
    const neighbor = statuses.get("zz-neighbor");
    const row = [context, own, ...(neighbor ? [neighbor] : [])].join(separator);
    return [...original(columns).slice(0, 2), "wrapped session ID", truncateToWidth(row, columns, "...")];
  };
  function rendered(columns: number) {
    overview(columns);
    const row = stripTerminalSequences(bottom.render(columns).at(-1)!);
    const [preceding, own, following] = row.split(statusMark);
    assert.notEqual(following, undefined, "footer kept both hit markers");
    const count = writes();
    for (let i = 0; i < 3; i++) overview(columns);
    assert.equal(writes(), count, "stable renders do not publish another status");
    return { preceding, own, following };
  }
  manager.configure({ ...manager.limits, concurrency: 5, launches: 12 });
  bar.setBar(shortMeterBar);
  assert.equal(rendered(66).own, idleFive);
  assert.notEqual(click("▫", -1, "press", 66)?.handled, true);
  assert.equal(click("▫", -1, "click", 66)?.handled, true, "idle padding belongs to the hit region");
  click("▫", -1, "click", 66);
  assert.equal(click("▫", -2, "click", 66)?.handled, undefined, "the divider is not clickable");

  const gate = Promise.withResolvers<void>();
  const usage = Promise.withResolvers<void>();
  const reported = Promise.withResolvers<void>();
  manager.submit("Light", undefined, async (_, record, report) => {
    await usage.promise;
    report(undefined, { cost: 0.125 });
    reported.resolve();
    await gate.promise;
    record(Promise.resolve({ cost: 0.125 }));
  });
  manager.tasks[0].activity = { label: "A long activity label", warning: false, since: 0, timeoutMinutes: 10 };
  advance(9_000);
  const meter = "🤖" + (nbsp + "▫").repeat(4);
  const lead = `${meter} 🤖 ${nbsp}1`;
  const unpriced = rendered(66);
  assert.equal(visibleWidth(unpriced.preceding), 36);
  assert.equal(visibleWidth(unpriced.own), 30);
  assert.equal(unpriced.own, `${lead} ${nbsp.repeat(7)} ${nbsp}0:09`);
  usage.resolve();
  await reported.promise;
  assert.equal(rendered(66).own, `${lead} ≈$0.125 ${nbsp}0:09`);
  assert.ok(click("0:09", 3, "click", 66)?.handled);
  assert.match(overview(66).join("\n"), /Light/);

  const narrow = rendered(50);
  assert.equal(visibleWidth(narrow.preceding), 27);
  assert.equal(narrow.own, `${lead} ${nbsp}0:09`);
  assert.equal(rendered(66).own, `${lead} ≈$0.125 ${nbsp}0:09`);
  statuses.set("zz-neighbor", "next");
  const shared = rendered(66);
  assert.equal(shared.own, `${lead} ${nbsp}0:09`);
  assert.equal(shared.following, " │ next");
  assert.equal(click("next", 0, "click", 66)?.handled, undefined);
  statuses.delete("zz-neighbor");
  advance(591_000);
  assert.equal(rendered(66).own, `${lead} ≈$0.125 10:00`);
  gate.resolve();
  await manager.collect(true);
  assert.equal(rendered(66).own, `${idleFive} 🤖 ${nbsp}1 ≈$0.125 10:00`);
});

test("aligned short fields keep totals, full partial amounts and warnings ahead of activity", async t => {
  const { manager, bar, overview, bottom, statuses, advance } = setup(t);
  statuses.delete("pi-context");
  statuses.delete("zz-neighbor");
  manager.configure({ ...manager.limits, concurrency: 5, launches: 12 });
  bar.setBar(shortMeterBar);
  for (let i = 0; i < 8; i++) manager.submit("Earlier Light", undefined,
    async (_, record) => record(Promise.resolve({ cost: 0 })));
  await manager.collect(true);
  manager.newRequest();
  const gate = Promise.withResolvers<void>();
  for (const name of ["a", "b", "c"]) {
    manager.submit(name, undefined, async (_, record, report) => {
      const price = { cost: 0.15, partial: name === "b" };
      report(undefined, price);
      await gate.promise;
      record(Promise.resolve(price));
    });
  }
  await Promise.resolve();
  const [active, warned] = manager.tasks;
  active.activity = { label: "Model response", warning: false, since: 0, timeoutMinutes: 10 };
  warned.activity = { label: "Tool: bash", warning: true, since: 0, timeoutMinutes: 10 };
  advance(71_000);
  const lead = `🤖🤖🤖${(nbsp + "▫").repeat(2)} 🤖 11`;
  const core = `${lead} ≈$0.450 ⚠ ${nbsp}1:11`;
  const alert = "⚠ #10 Tool: bash 1:11";
  function rendered(columns: number) {
    overview(columns);
    const [, own, end] = stripTerminalSequences(bottom.render(columns)[2]).split(statusMark);
    assert.equal(end, "", "the native footer didn't clip our status");
    return own;
  }
  assert.equal(rendered(100), `${core} Model response ${alert}`);
  assert.equal(rendered(visibleWidth(`${core} ${alert}`)), `${core} ${alert}`);
  assert.equal(rendered(visibleWidth(core)), core);
  assert.equal(rendered(visibleWidth(core) - 1), `${lead} ${nbsp.repeat(7)} ${nbsp}1:11`, "don't clip the subtotal icon");
  const slots = "🤖🤖🤖" + (nbsp + "▫").repeat(2);
  assert.equal(rendered(21), `${slots} 🤖 11 1:11`, "drop padding before clipping elapsed time");
  assert.equal(rendered(20), `${slots} 🤖11 1:11`);
  assert.equal(rendered(100), `${core} Model response ${alert}`);
  gate.resolve();
  await manager.collect(true);
});

test("profile headings follow each child through queue, narrow action rows and restored history", async t => {
  const { manager, tui, click, overview, target } = setup(t);
  tui.terminal.rows = 80;
  const gate = Promise.withResolvers<void>();
  manager.submit("Investigate.", undefined, () => gate.promise, { model: "fixture/astra", thinking: "high" });
  manager.submit("Run tests.", undefined, async () => {}, { model: "fixture/org/terra", thinking: "off" });
  click("🤖");
  const rows = overview().slice(3);
  assert.match(rows[0], /^ #1  ● running  ·  🤖 astra  ·  high$/);
  assert.match(rows[1], /0:00 +· +0 tool calls +\[ Ask to wrap up \]/);
  assert.equal(rows[2], " Investigate.");
  assert.match(rows[4], /^ #2  ○ queued +·  🤖 org\/terra  ·  off$/);
  assert.equal(rows[5], " Run tests.");
  const narrow = overview(26);
  assert.ok(narrow.every(line => visibleWidth(line) <= 26));
  assert.match(narrow.join("\n"), /running\n 🤖 astra  ·  high/);
  const hit = target("[ Ask to wrap up ]", 26);
  assert.ok(hit("press") && hit("click"));
  assert.equal(manager.tasks[0].wrapRequested, true);
  gate.resolve();
  await manager.collect(true);
  manager.restore(JSON.parse(JSON.stringify(await manager.snapshot())));
  const restored = overview().join("\n");
  assert.match(restored, /completed +·  🤖 astra  ·  high\n +0:00 +·  Wrapped up/);
  assert.match(restored, /completed +·  🤖 org\/terra  ·  off/);
  assert.doesNotMatch(restored, /fixture|Light|Standard/);
});

test("F3 independently previews and saves model and thinking visibility", async t => {
  const writes: View[] = [];
  const { manager, tui, click, overview, input } = setup(t, undefined, defaultView,
    async (_, view) => { writes.push(view); return true; });
  tui.terminal.rows = 80;
  manager.submit("Check.", undefined, async () => {}, { model: "fixture/terra", thinking: "medium" });
  await manager.collect(true);
  click("🤖");
  for (const key of [f3, down, down, down, down, down]) input(key);
  assert.match(overview().join("\n"), /→ Model/);
  input(" ");
  assert.match(overview()[2], /🤖  ·  medium/);
  input(down);
  assert.match(overview().join("\n"), /→ Thinking/);
  input(" ");
  assert.match(overview()[2], /completed  ·  0:00/);
  input(up);
  input(" ");
  assert.match(overview()[2], /🤖 terra$/);
  input(enter);
  await settle();
  assert.deepEqual(writes, [{ ...defaultView, thinking: false }]);
  assert.match(overview()[3], /🤖 terra$/);
});

test("each child shows its own known cost live, after failure and on restore", async t => {
  const { manager, click, overview, tui } = setup(t);
  tui.terminal.rows = 80;
  const finish = Promise.withResolvers<void>();
  manager.submit("First", undefined, async (_, record, report) => {
    report(undefined, { cost: 0 });
    await finish.promise;
    record(Promise.resolve({ cost: 1.2836, partial: true }));
    throw new Error("failure after usage");
  });
  manager.submit("Second", undefined, async (_, record) => record(Promise.resolve({ cost: 0.42 })));
  click("0:00");
  assert.doesNotMatch(overview().join("\n"), /≈|partial/);
  await Promise.resolve();
  assert.match(overview()[3], /running .*≈\$0\.000/);
  assert.doesNotMatch(overview().find(line => line.includes("queued"))!, /≈/);
  finish.resolve();
  await manager.collect(true);
  const snapshot = await manager.snapshot();
  const final = overview().join("\n");
  assert.match(final, /completed .*≈\$0\.420  ·/);
  assert.match(final, /failed .*≈\$1\.284 partial/);
  manager.restore(snapshot);
  assert.equal(overview().join("\n"), final);
  const narrow = overview(36);
  assert.ok(narrow.every(line => visibleWidth(line) <= 36));
  assert.match(narrow.join(" ").replace(/\s+/g, " "), /≈\$1\.284 partial/);
});

test("Cost remains reachable by mouse in a short F3 editor", async t => {
  const { tui, manager, click, input, overview, wheel, target } = setup(t);
  manager.submit("Short terminal", undefined, async (_, record) => record(Promise.resolve({ cost: 0.42 })));
  await manager.collect(true);
  click("0:00");
  input(f3);
  tui.terminal.rows = 40;
  assert.match(overview().join("\n"), /Cost/);
  tui.terminal.rows = 30;
  const lines = overview();
  assert.doesNotMatch(lines.join("\n"), /Cost/);
  const y = lines.findIndex(line => line.includes("Prompt"));
  for (let i = 0; i < 5; i++) wheel(1, y);
  assert.match(overview()[2], /≈\$0\.420/);
  const cost = target("Cost");
  assert.ok(cost("press"));
  assert.ok(cost("click"));
  assert.doesNotMatch(overview()[2], /≈/);
});

test("F3 previews and saves Cost independently of tokens and the bottom bar", async t => {
  const writes: View[] = [];
  const { manager, tui, click, overview, input, statuses } = setup(t, undefined, defaultView,
    async (_, view) => { writes.push(view); return true; });
  tui.terminal.rows = 80;
  manager.submit("Check", undefined, async (_, record) => record(Promise.resolve({ tokens: 123, cost: 0.42 })),
    { model: "fixture/terra", thinking: "medium" });
  await manager.collect(true);
  click("≈$0.420");
  input(f3);
  input(up);
  input(up);
  assert.match(overview().join("\n"), /→ Cost/);
  assert.match(overview()[3], /123 tokens  ·  ≈\$0\.420/);
  input(" ");
  assert.doesNotMatch(overview()[3], /≈/);
  input(enter);
  await settle();
  assert.deepEqual(writes, [{ ...defaultView, cost: false }]);
  assert.match(overview()[4], /123 tokens/);
  assert.doesNotMatch(overview().join("\n"), /≈/);
  assert.match(stripTerminalSequences(statuses.get("pi-workers")!), /≈\$0\.420/);
  for (const key of [f3, "r", enter]) input(key);
  await settle();
  assert.match(overview()[4], /≈\$0\.420/);
});

test("saved tokens can be hidden in F3 without hiding the branch total or child context", async t => {
  const writes: View[] = [];
  const { manager, tui, click, overview, input, statuses, bar, bottom } = setup(t, undefined, defaultView,
    async (_, view) => { writes.push(view); return true; });
  tui.terminal.rows = 80;
  manager.restore({ completed: 2, failed: 0, tasks: [
    { taskId: 2, name: "Explore", state: "completed", elapsed: 6000, estimatedContextSaved: 32400,
      context: { tokens: 46000, contextWindow: 256000 } },
  ] });
  for (const [id, subtotal] of [["totalTime", "Σ 0:06"], ["saved", "-32.4k"]] as const) {
    bar.setBar([{ id, format: "short" }]);
    overview(width);
    const full = stripTerminalSequences(bottom.render(width)[2]);
    assert.ok(full.includes(subtotal + " ⚠"), full);
    const small = visibleWidth(full) - 1;
    overview(small);
    assert.doesNotMatch(stripTerminalSequences(bottom.render(small)[2]), /Σ|0:06|32\.4|saved|⚠/);
  }
  overview(width);
  click("32.4k");
  assert.match(overview()[3], /ctx 46k\/256k \(18%\)  ·  -32\.4k/);
  input(f3);
  input(up);
  assert.match(overview().join("\n"), /→ Saved tokens/);
  input(" ");
  input(enter);
  await settle();
  assert.deepEqual(writes, [{ ...defaultView, saved: false }]);
  assert.match(overview()[3], /ctx 46k/);
  assert.doesNotMatch(overview()[3], /32\.4k/);
  assert.match(stripTerminalSequences(statuses.get("pi-workers")!), /-32\.4k/);
});

test("live context resets after compaction and survives completion and restore beside cumulative tokens", async t => {
  const { manager, click, overview, above } = setup(t);
  const running = Promise.withResolvers<(usage: unknown) => void>();
  const finish = Promise.withResolvers<void>();
  manager.submit("live", undefined, async (_, record, report) => {
    running.resolve(report);
    await finish.promise;
    record(Promise.resolve({ tokens: 53183 }));
  });
  const report = await running.promise;
  click("0:00");
  assert.doesNotMatch(overview()[3], /ctx/);
  report({ tokens: 32000, contextWindow: 128000 });
  assert.match(overview()[3], /running  ·  0:00  ·  ctx 32k\/128k \(25%\)    ·    0 tool calls    \[ Ask to wrap up \]$/);
  report({ tokens: null, contextWindow: 128000 });
  assert.doesNotMatch(overview()[3], /ctx/);
  report({ tokens: 18200, contextWindow: 128000 });
  finish.resolve();
  await manager.collect(true);
  const snapshot = await manager.snapshot();
  const final = overview()[3];
  assert.match(final, /completed  ·  0:00  ·  53,183 tokens  ·  ctx 18\.2k\/128k \(14%\)  ·  0 tool calls$/);
  manager.restore(JSON.parse(JSON.stringify(snapshot)));
  assert.equal(overview()[3], final);
  const narrow = above.render(36).map(stripTerminalSequences);
  assert.ok(narrow.every(line => visibleWidth(line) <= 36));
  assert.match(narrow.join(" ").replace(/\s+/g, " "), /53,183 tok ctx 18\.2k\/128k \(14%\)/);
  manager.restore({ ...snapshot, tasks: [{ ...snapshot.tasks[0], context: { tokens: 100, contextWindow: 0 } }] });
  assert.match(overview()[3], /53,183 tokens  ·  0 tool calls$/);
});

test("a report opens in place of the prompt and Esc returns to the same place in the list", async t => {
  const { click, overview, above, input, target, wheel, manager, tui } = setup(t);
  tui.terminal.rows = 40;
  const report = "**Verdict:** fine\n\n" + Array.from({ length: 60 }, (_, i) => `- item ${i}`).join("\n");
  manager.submit("Inspect 界. Full instructions.", undefined, async () => ({ text: report }), { model: "fixture/org/terra", thinking: "low" });
  manager.submit("Check tests.", undefined, async () => { throw new Error("**Missing** dependency\nSecond line"); });
  manager.submit("No report.", undefined, async () => {});
  await manager.collect(true);
  click("0:00");
  const closed = overview().join("\n");
  assert.match(closed, / {5}\*\*Missing\*\* dependency\n Check tests\.  \[ read report \]/);
  assert.match(closed, /Inspect 界\.  \[ more \]  \[ read report \]/);
  assert.doesNotMatch(closed, /Full instructions|Verdict|Second line/);
  const open = target("[ read report ]", width, 1);
  assert.ok(open("press") && open("click"));
  const page = overview();
  assert.deepEqual(above.render(width), [], "the list makes room");
  assert.match(page[1], /^ #1  ✓ completed  ·  0:00  ·  0 tool calls  ·  org\/terra +1 of 2$/);
  assert.equal(page[2].trim(), "Inspect 界.");
  assert.equal(page[4].trim(), "Verdict: fine", "a finished report is formatted");
  assert.match(page.at(-2)!, /←→ child   ↑↓ PgUp\/PgDn scroll   P prompt   Esc back +Lines 1–\d+ of 62/);
  wheel(5);
  assert.match(overview().join("\n"), /Lines 6–/);
  input("\x1b[6~");
  input("\x1b[6~");
  input("\x1b[6~");
  assert.match(overview().join("\n"), /item 59/);
  assert.deepEqual(overview().slice(0, 4), page.slice(0, 4), "the heading stays in view");
  input("p");
  assert.match(overview().join("\n"), /Full instructions\.[\s\S]*P report/);
  input("p");
  input(left);
  input(right);
  assert.match(overview().join("\n"), /#2  × failed[\s\S]*2 of 2[\s\S]*\*\*Missing\*\* dependency\n Second line/, "a failure stays plain");
  input(right);
  for (const rows of [6, 10, 24]) {
    tui.terminal.rows = rows;
    for (const columns of [1, 2, 11, 40, 160]) {
      const lines = overview(columns);
      assert.ok(lines.length <= rows - 5 && lines.every(line => visibleWidth(line) <= columns), `${columns}×${rows}`);
    }
  }
  assert.match(overview(40)[1], /failed +2 of 2/);
  input(left);
  tui.terminal.rows = 10;
  assert.match(overview(24).join("\n"), /^ #1 [^\n]*1 of 2\n Verdict[\s\S]*Esc back$/, "a tiny page still shows the report");
  tui.terminal.rows = 40;
  input(escape);
  await settle();
  assert.equal(overview().join("\n"), closed);
});

test("reports are safe to show after restore; legacy and malformed entries have none", async t => {
  const { manager, overview, target, click, input } = setup(t);
  const text = "\x1b[2JFirst\r\n\n\t[ read report ]\x07\nLast";
  manager.submit("Prompt.", undefined, async () => ({ text }));
  assert.deepEqual(await manager.collect(true), [{ taskId: 1, value: { text } }]);
  const saved = await manager.snapshot();
  manager.restore(JSON.parse(JSON.stringify(saved)));
  click("0:00");
  const open = target("[ read report ]", 28);
  open("press");
  open("click");
  const shown = overview(28).join("\n");
  assert.match(shown, /First[\s\S]*Last/);
  assert.doesNotMatch(shown, /[\r\t\x07]|\[2J/);
  input(escape);
  await settle();
  for (const output of [undefined, 123]) {
    manager.restore({ ...saved, tasks: [{ ...saved.tasks[0], output }] });
    assert.equal(overview().at(-1), " Prompt.");
  }
});

test("rows show what sets a child apart, and why it failed", async t => {
  const { manager, overview, click, tui } = setup(t);
  tui.terminal.rows = 80;
  const rules = "Work read-only. Never edit files.\n";
  const error = (message: string) => async () => { throw new Error(message); };
  manager.submit(rules + "Audit the labels.", undefined, error('429: {"type":"error","error":{"message":"Rate \\"limit\\" reached.\\nWait."}}'));
  manager.submit(rules + "Run the tests.", undefined, error("Plain {error}\nstack"));
  manager.submit(rules, undefined, async () => {});
  await manager.collect(true);
  click("0:00");
  assert.deepEqual(childRows(overview()), [
    "#3 ✓ completed · 0:00 · 0 tool calls Work read-only. [ more ]",
    "#2 × failed · 0:00 · 0 tool calls Plain {error} … Run the tests. [ more ] [ read report ]",
    '#1 × failed · 0:00 · 0 tool calls 429: Rate "limit" reached. … Audit the labels. [ more ] [ read report ]',
  ]);
});

test("a child killed before 0.57.0 still loads, and its failure needs no explanation", async t => {
  const { manager, overview, click } = setup(t);
  manager.restore({ completed: 0, failed: 1, tasks: [
    { taskId: 1, name: "Old", state: "failed", elapsed: 1000, output: "Killed by user.", wrapRequested: true, killed: true }] });
  click("🤖");
  assert.match(childRows(overview())[0], /^#1 × failed · 0:01 · Killed by you Old/);
  assert.equal(manager.failed, 1);
});

test("the list keeps its place while children start and finish", async t => {
  const { manager, tui, click, submit, overview, wheel, target } = setup(t, undefined, { ...defaultView, toolCalls: false, context: false });
  tui.terminal.rows = 20;
  manager.configure({ ...manager.limits, concurrency: 2, launches: 20 });
  for (let i = 1; i <= 6; i++) manager.submit(`Done ${i}. More ${"text ".repeat(80)}${i}.`, undefined, async () => {});
  await manager.collect(true);
  const first = submit("Running A.");
  const second = submit("Running B.");
  submit("Waiting C.");
  click("🤖");
  const body = () => overview().slice(3).join("\n");
  const top = body();
  assert.match(top, /Running A/);
  wheel(9);
  const reading = body();
  assert.match(reading, /^ #6  ✓/);
  first.resolve();
  await first.result;
  assert.equal(body(), reading, "a finished child in view stays");
  submit("Waiting D.");
  assert.equal(body(), reading);
  // An expanded prompt goes first, even below another finished child.
  const more = target("[ more ]", width, 1);
  more("press");
  more("click");
  const opened = body();
  assert.match(opened, /Done 5[\s\S]*text/);
  second.resolve();
  await second.result;
  assert.equal(body(), opened);
  wheel(-100);
  assert.match(body(), /^ #9  ●/);
  submit("Waiting E.");
  assert.match(body(), /^ #9  ●/, "the top stays the top");
});

test("the list says when the agent stopped a child, and when its run ended", async t => {
  const { manager, click, overview } = setup(t);
  for (const [stop, text] of [[() => manager.cancelTask(1), "#1 stopped by the agent"],
    [() => manager.cancel("Parent run aborted."), "#2 cancelled"]] as const) {
    manager.submit("task", undefined, signal => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    }));
    if (!overview().length) click("🤖");
    assert.match(overview().join("\n"), /● running/);
    await stop();
    assert.ok(overview()[2].includes(text), overview()[2]);
  }
});

test("a short terminal scrolls by rendered line through all prompts", t => {
  const { tui, above, manager, submit, click, overview, wheel } = setup(t, undefined, { ...defaultView, prompt: "full" });
  manager.configure({ ...manager.limits, concurrency: 3 });
  submit("first\n\x1b[2J" + "界".repeat(100));
  submit("second");
  submit("third");
  click("#1 0:00");
  const prompts = overview().slice(3);
  const first = prompts.findIndex(line => line.includes("first"));
  assert.match(prompts[first - 1], /● running  ·  0:00 +·    0 tool calls    \[ Ask to wrap up \]$/);
  assert.equal(prompts[first], " first");
  assert.equal(prompts.slice(first + 1, first + 4).map(line => line.trim()).join(""), "界".repeat(100));
  assert.ok(prompts.some(line => line.includes("second")));
  assert.ok(prompts.some(line => line.includes("third")));
  tui.terminal.rows = 10;
  const lines = overview();
  assert.equal(lines.length, 5);
  for (let i = 0; i < prompts.length - 1; i++) {
    assert.ok(above.render(width).every(line => !/[\r\n]|\x1b\[2J/.test(line) && visibleWidth(line) <= width));
    assert.deepEqual(overview().slice(3), prompts.slice(i, i + 2));
    wheel(1);
  }
  wheel(-1);
  assert.deepEqual(overview().slice(3), prompts.slice(-3, -1));
  // Pi turns a fast spin into several lines.
  wheel(-100);
  assert.deepEqual(overview().slice(3), prompts.slice(0, 2));
  wheel(3);
  assert.deepEqual(overview().slice(3), prompts.slice(3, 5));
  wheel(100);
  assert.deepEqual(overview().slice(3), prompts.slice(-2));
});

test("an open overview groups running, queued and finished children through the last completion", async t => {
  const { manager, overview, submit, click, advance } = setup(t);
  const completed = submit("already done");
  completed.resolve();
  await completed.result;
  const failed = submit("already failed");
  failed.reject(new Error("task failed"));
  await failed.result;

  const running = submit("working now");
  const next = submit("waiting next");
  click(`#${running.id} 0:00`);
  assert.match(overview()[1], /^\s*Children  4\b/);
  const finished = ["#1 ✓ completed · 0:00 · 0 tool calls already done", "#2 × failed · 0:00 · 0 tool calls task failed already failed [ read report ]"];
  assert.deepEqual(childRows(overview()).slice(0, 2), ["#3 ● running · 0:00 · 0 tool calls [ Ask to wrap up ] working now", "#4 ○ queued waiting next"]);
  assert.deepEqual(childRows(overview()).slice(2).sort(), finished);
  advance(2_000);
  assert.deepEqual(childRows(overview()).slice(0, 2), ["#3 ● running · 0:02 · 0 tool calls [ Ask to wrap up ] working now", "#4 ○ queued waiting next"]);

  running.resolve();
  await running.result;
  finished.push("#3 ✓ completed · 0:02 · 0 tool calls working now");
  assert.equal(childRows(overview())[0], "#4 ● running · 0:00 · 0 tool calls [ Ask to wrap up ] waiting next");
  assert.deepEqual(childRows(overview()).slice(1).sort(), finished);
  advance(1_000);
  next.resolve();
  await manager.collect(true);
  const history = overview();
  assert.match(history[1], /^\s*Children  4\b/);
  assert.deepEqual(childRows(history).sort(), [...finished, "#4 ✓ completed · 0:01 · 0 tool calls waiting next"]);
  advance(10_000);
  assert.deepEqual(overview(), history);
  const finalTimer = `#${next.id} 0:01`;
  assert.equal(click(finalTimer)?.handled, true);
  assert.deepEqual(overview(), []);
  assert.notEqual(click(finalTimer, 3, "press")?.handled, true);
  assert.deepEqual(overview(), []);
  assert.equal(click(finalTimer, 3)?.handled, true);
  assert.deepEqual(overview(), history);
});

test("a child cancelled in the queue shows that it never started", async t => {
  const { submit, click, overview, advance } = setup(t);
  submit("first");
  const controller = new AbortController();
  const queued = submit("never started", controller.signal);
  click("#1 0:00");
  advance(3_000);
  controller.abort();
  await queued.result;
  assert.deepEqual(childRows(overview()), ["#1 ● running · 0:03 · 0 tool calls [ Ask to wrap up ] first", "#2 ⊘ cancelled · Never started never started [ read report ]"]);
});

test("finished totals align beside runtimes, wrap safely and survive a snapshot", async t => {
  const { manager, advance, above, click, tui } = setup(t);
  tui.terminal.rows = 50;
  manager.submit("Check the session restore logic", undefined, async (_, record) => {
    advance(83_000);
    record(Promise.resolve({ tokens: 8412 }));
  });
  manager.submit("Trace a child runner timeout", undefined, async (_, record) => {
    advance(601_000);
    record(Promise.resolve({ tokens: 18760 }));
    throw new Error("failed after a turn");
  });
  await manager.collect(true);
  const snapshot = await manager.snapshot();
  const rows = (cols: number) => above.render(cols).map(stripTerminalSequences).slice(3);
  click("#2 10:01");
  const wide = rows(72);
  assert.equal(wide.length, 6);
  assert.match(wide[0], /^ #2  × failed +·  10:01  ·  18,760 tokens  ·  0 tool calls$/);
  assert.equal(wide[1], "     failed after a turn");
  assert.equal(wide[2], " Trace a child runner timeout  [ read report ]");
  assert.equal(wide[3], " " + "─".repeat(70));
  assert.match(wide[4], /^ #1  ✓ completed  ·   1:23  ·   8,412 tokens  ·  0 tool calls$/);
  assert.equal(wide[5], " Check the session restore logic");
  assert.equal(wide[0].indexOf("tokens"), wide[4].indexOf("tokens"));
  assert.equal(wide[0].indexOf(":"), wide[4].indexOf(":"));
  assert.match(rows(58)[0], /^ #2  × failed +0 tool calls$/);
  assert.equal(rows(58)[1], " 10:01  18,760 tok");
  for (const cols of [16, 24, 43, 58, 72]) {
    assert.ok(above.render(cols).every(line => visibleWidth(line) <= cols));
    const text = rows(cols).join(" ").replace(/\s+/g, " ");
    assert.equal(text.match(/1:23/g)?.length, 1);
    assert.match(text, /10:01/);
    const label = cols < 64 ? "tok" : "tokens";
    assert.ok(text.includes(`18,760 ${label}`));
    assert.ok(text.includes(`8,412 ${label}`));
  }
  manager.restore(JSON.parse(JSON.stringify(snapshot)));
  assert.deepEqual(rows(72), wide);
  manager.restore({ ...snapshot, tasks: snapshot.tasks.map(task => ({ ...task, tokens: "bad" })) });
  assert.match(rows(72)[4], /completed  ·   1:23  ·  0 tool calls$/);
});

test("the overview reopens after Escape and keeps prior children across requests", async t => {
  const { manager, overview, submit, advance, click, input } = setup(t);
  const child = submit("one child");
  advance(3000);
  child.resolve();
  await manager.collect(true);
  click("0:03");
  const history = overview();
  assert.match(history[1], /^\s*Children  1\b/);
  assert.deepEqual(childRows(history), ["#1 ✓ completed · 0:03 · 0 tool calls one child"]);
  assert.equal(input(escape), true);
  assert.deepEqual(overview(), []);
  assert.equal(input(escape), false);
  click("0:03");
  assert.deepEqual(overview(), history);
  manager.newRequest();
  assert.deepEqual(overview(), history);
  submit("new child");
  advance(1_000);
  assert.match(overview()[1], /^\s*Children  2\b/);
  assert.deepEqual(childRows(overview()), ["#2 ● running · 0:01 · 0 tool calls [ Ask to wrap up ] new child", "#1 ✓ completed · 0:03 · 0 tool calls one child"]);
});

test("inline actions only accept a matching press and click, even across redraws", async t => {
  const { manager, submit, click, target, overview, advance } = setup(t);
  manager.configure({ ...manager.limits, concurrency: 2 });
  const first = submit("first");
  submit("[ Ask to wrap up ]");
  click("0:00");
  const ask = "[ Ask to wrap up ]";
  const action = target(ask);
  assert.notEqual(target(ask, width, 2)("press"), true, "prompt is inert");
  assert.notEqual(action("press", -1), true);
  assert.notEqual(action("press", ask.length), true);
  assert.equal(action("press"), true);
  assert.equal(manager.tasks[0].wrapRequested, undefined);
  first.resolve();
  await first.result;
  overview();
  action("click");
  assert.equal(manager.tasks[1].wrapRequested, undefined, "the row now belongs to #2");
  const next = target(ask);
  assert.equal(next("press", ask.length - 1), true);
  advance(1000);
  overview();
  assert.equal(next("click", ask.length - 1), true);
  assert.equal(manager.tasks[1].wrapRequested, true);
  assert.match(overview()[2], /Asked #2 to wrap up\. Still running\./);
});

test("narrow inline confirmation kills only the named child and preserves usage through settlement", async t => {
  const { manager, click, submit, target, overview, tui } = setup(t);
  tui.terminal.rows = 46;
  const finish = Promise.withResolvers<void>();
  manager.submit("Review the patch.", undefined, async (_, _record, context, _monitor, controls) => {
    context({ tokens: 43600, contextWindow: 128000 });
    for (let i = 0; i < 27; i++) controls.toolStarted();
    await finish.promise;
  });
  submit("next");
  await Promise.resolve();
  click("0:00");
  function hit(label: string) {
    const button = target(label, 57);
    assert.equal(button("press"), true);
    assert.equal(button("click"), true);
  }
  assert.match(overview(142)[3], /ctx 43\.6k\/128k \(34%\)  ·   27 tool calls    \[ Ask to wrap up \]$/);
  const narrow = overview(57);
  assert.match(narrow[3], /ctx 43\.6k\/128k \(34%\)$/);
  assert.match(narrow[4], /^     27 tool calls +\[ Ask to wrap up \]$/);
  assert.equal(visibleWidth(narrow[4]), 56);
  hit("[ Ask to wrap up ]");
  assert.match(overview(57)[4], /27 tool calls +Wrap-up requested  \[ Kill… \]$/);
  hit("[ Kill… ]");
  assert.match(overview(57)[5], /Kill #1 now\? Edits remain\.  \[ Cancel \]  \[ Kill #1 \]/);
  hit("[ Cancel ]");
  assert.match(overview(57)[2], /Kill canceled\. #1 is still running\./);
  hit("[ Kill… ]");
  hit("[ Kill #1 ]");
  assert.match(overview(57)[4], /27 tool calls +Killing…$/);
  assert.doesNotMatch(overview(57).join("\n"), /F2|\[ Kill/);
  finish.resolve();
  await manager.tasks[0].result;
  const done = overview(57).join("\n");
  assert.match(done, /#1 killed  ·  27 tool calls  ·  #2 started/);
  assert.match(done, /#1  ⊘ cancelled +Killed by you  27 tool calls\n 0:00  ctx 43\.6k\/128k \(34%\)/);
  assert.match(done, /#2  ● running/);
});

test("F2 focuses running children across scroll boundaries; confirmation defaults to Cancel", t => {
  const { manager, click, input, submit, overview, tui, above } = setup(t);
  tui.terminal.rows = 12;
  manager.configure({ ...manager.limits, concurrency: 2 });
  submit("first\n".repeat(10));
  submit("second");
  submit("third");
  click("0:00");
  for (const key of [up, down, left, right, enter]) assert.equal(input(key), false);
  assert.equal(input(f2), true);
  assert.equal(input(up), true);
  assert.match(overview().join("\n"), /#2  ● running/);
  assert.equal(input(down), true);
  assert.match(overview().join("\n"), /#1  ● running/);
  input(down);
  assert.equal(input(enter), true);
  assert.equal(manager.tasks[1].wrapRequested, true);
  assert.equal(manager.tasks[0].wrapRequested, undefined);
  input(enter);
  assert.match(above.render(142).join("\n"), /\x1b\[44m\x1b\[1m\[ Cancel \]/);
  assert.match(overview()[1], /← → choose   Esc cancel/);
  input(enter);
  assert.match(overview()[2], /Kill canceled/);
  input(enter);
  input(right);
  input(left);
  input(enter);
  assert.match(overview()[2], /Kill canceled/);
  input(enter);
  input(right);
  assert.equal(input(escape), true);
  assert.match(overview()[2], /Kill canceled/);
  assert.equal(manager.tasks[1].killed, undefined);
  assert.equal(input(escape), true);
  assert.deepEqual(overview(), []);
});

test("completion during confirmation never redirects Enter to a replacement child", async t => {
  const { manager, click, input, submit, overview } = setup(t);
  const first = submit("first");
  submit("next");
  manager.tasks[0].toolCalls = 1;
  click("0:00");
  overview();
  for (const key of [f2, enter, enter, right]) assert.equal(input(key), true);
  assert.match(overview(142)[3], /1 tool call +Kill #1 now\?/);
  first.resolve();
  await first.result;
  assert.equal(input(enter), true, "consume stale confirmation before repaint");
  const lines = overview();
  assert.match(lines[2], /#1 had already ended\. *$/);
  assert.match(lines.join("\n"), /Wrapped up  1 tool call\b/);
  assert.doesNotMatch(lines.join("\n"), /Kill #/);
  assert.equal(manager.tasks[1].wrapRequested, undefined);
  assert.equal(input(enter), false);
});

test("an Enter meant for a child that just ended never sends the draft", async t => {
  const { bar, prompt, click, input, submit, overview, notifications } = setup(t);
  prompt.getText = () => "Half a mess";
  const first = submit("first");
  const next = submit("next");
  click("0:00");
  input(f2);
  first.resolve();
  await first.result;
  assert.match(overview()[2], /#1 completed\./);
  assert.equal(input("\x1b[?62c"), false, "a terminal reply is not a key");
  assert.equal(input(enter), true);
  assert.match(overview()[2], /#1 had already ended\. Your message was not sent\./);
  assert.equal(input(enter), false, "the next Enter sends it");
  assert.doesNotMatch(overview()[2], /not sent/);

  // The list can close together with the last child.
  bar.setBar([{ id: "running", format: "short" }, { id: "queued", format: "short" }].toReversed() as BarItem[]);
  input(f2);
  next.resolve();
  await next.result;
  assert.equal(input(enter), true);
  assert.deepEqual(overview(), []);
  assert.match(notifications[0], /#2 had already ended\. Your message was not sent\./);

  const last = submit("last");
  click("🤖");
  input(f2);
  last.resolve();
  await last.result;
  assert.equal(input("x"), false);
  assert.equal(input(enter), false, "typing returns to the prompt");
});

test("dialog input and typing do not trigger actions; tiny widths stay within bounds", t => {
  const { tui, manager, submit, click, overview, input, target, prompt } = setup(t);
  submit("界🔎".repeat(20));
  click("0:00");
  const action = target("[ Ask to wrap up ]");
  input(f2);
  tui.hasOverlay = () => true;
  for (const key of [f2, enter, down, escape]) assert.equal(input(key), false);
  assert.notEqual(action("press"), true);
  tui.hasOverlay = () => false;
  prompt.isShowingAutocomplete = () => true;
  assert.equal(input(f2), false);
  prompt.isShowingAutocomplete = () => false;
  input(f2);
  assert.equal(input("x"), false);
  assert.equal(input(enter), false);
  assert.equal(manager.tasks[0].wrapRequested, undefined);
  input(f2);
  for (let i = 0; i < 3; i++) {
    for (const w of [1, 2, 4, 8, 12, 16, 22, 34, 46, 57, 90, 142]) {
      const lines = overview(w);
      assert.ok(lines.length <= tui.terminal.rows / 2);
      assert.ok(lines.every(line => visibleWidth(line) <= w));
    }
    if (i < 2) input(enter);
  }
  input(right);
  assert.equal(input("\x1b[13;1:2u"), true);
  assert.equal(manager.tasks[0].killed, undefined);
  assert.equal(input(enter), true);
  assert.equal(manager.tasks[0].killed, true);
});

test("Escape stays with dialogs and editor autocomplete while the overview is open", t => {
  const { prompt, editor, input, submit, click, overview } = setup(t);
  submit("single child");
  click("0:00");
  prompt.isShowingAutocomplete = () => true;
  assert.equal(input(escape), false);
  prompt.isShowingAutocomplete = () => false;
  assert.equal(input("\x1b[27;1:3u"), false, "Kitty Escape release after dismissing autocomplete");
  editor.clear();
  editor.addChild(new Container());
  assert.equal(input(escape), false);
  assert.match(overview().join("\n"), /single child/);
});

test("Escape is consumed only when the overview is open, and clear removes the UI hooks", t => {
  const { above, bottom, originalMouse, overview, input, listeners, submit, click, clear, statuses, originalStatuses } = setup(t);
  submit("single child");
  assert.equal(input(escape), false);
  assert.equal(click("0:00")?.handled, true);
  assert.match(overview().join("\n"), /single child/);
  assert.equal(input("a"), false);
  assert.equal(input(escape), true);
  assert.deepEqual(overview(), []);
  assert.equal(input(escape), false);

  assert.equal(click("0:00")?.handled, true);
  clear();
  assert.equal(above.children.length, 0);
  assert.equal(listeners.size, 0);
  assert.deepEqual(statuses, originalStatuses);
  assert.equal(bottom.handleMouse, originalMouse);
});

test("the footer preserves an existing mouse handler for other clicks and after clear", t => {
  const handler = t.mock.fn(() => ({ handled: true }));
  const { builtin, click, clear } = setup(t, handler);
  assert.equal(builtin.handleMouse, handler);
  assert.equal(click(before)?.handled, true);
  assert.equal(handler.mock.callCount(), 1);
  assert.equal(handler.mock.calls[0].this, builtin);

  clear();
  assert.equal(builtin.handleMouse, handler);
  assert.equal(click(before)?.handled, true);
  assert.equal(handler.mock.callCount(), 2);
});
