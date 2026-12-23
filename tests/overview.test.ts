import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  FooterComponent, type ExtensionUIContext, type ExtensionWidgetOptions, type TerminalInputHandler,
} from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { Manager } from "../src/manager.ts";
import { footer } from "../src/status.ts";

const width = 100;
const before = "進捗状況";
const after = "隣の状態 #1 0:00";
const escape = "\x1b";

type Widget = Component & { dispose?(): void };
type WidgetFactory = (tui: TUI, theme: ExtensionUIContext["theme"]) => Widget;

function setup(t: TestContext, existingHandler?: Component["handleMouse"]) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const statuses = new Map([["pi-context", `\x1b[36m${before}\x1b[39m`], ["zz-neighbor", after]]);
  const originalStatuses = new Map(statuses);
  const above = new Container();
  const editor = new Container();
  const prompt = Object.assign(new Container(), { getText: () => "", onSubmit() {}, isShowingAutocomplete: (): boolean => false });
  editor.addChild(prompt);
  const below = new Container();
  const bottom = new Container();
  const builtin = Object.create(FooterComponent.prototype) as FooterComponent & Component;
  builtin.render = (columns: number) => {
    const status = [...statuses].sort(([a], [b]) => a.localeCompare(b))
      .map(([, value]) => value.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim()).join(" ");
    return ["working directory", "model info", truncateToWidth(status, columns, "...")];
  };
  builtin.invalidate = () => {};
  if (existingHandler) builtin.handleMouse = existingHandler;
  bottom.addChild(builtin);
  const originalMouse = bottom.handleMouse;
  const tui = Object.assign(new Container(), {
    children: [above, editor, below, bottom],
    mode: "fullscreen" as const,
    terminal: { columns: width, rows: 30 },
    requestRender() {},
    hasOverlay: () => false,
  });
  const widgets = new Map<string, { component: Widget; parent: Container }>();
  const listeners = new Set<TerminalInputHandler>();
  const theme = {
    bold: (value: string) => value,
    fg: (_color: string, value: string) => `\x1b[35m${value}\x1b[39m`,
  } as ExtensionUIContext["theme"];
  const ui = {
    theme,
    setStatus(key: string, value?: string) {
      if (value === undefined) statuses.delete(key);
      else statuses.set(key, value);
    },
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
        const component = content(tui as unknown as TUI, theme);
        parent.addChild(component);
        widgets.set(key, { component, parent });
      }
    },
    onTerminalInput(listener: TerminalInputHandler) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  } satisfies Pick<ExtensionUIContext, "theme" | "setStatus" | "setWidget" | "onTerminalInput">;
  const manager = new Manager<void>({ concurrency: 1, launches: 8, timeoutMinutes: 10 }, () => bar.paint());
  const bar = footer(ui as ExtensionUIContext, manager);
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
  return {
    tui, prompt, editor, above, below, bottom, builtin, originalMouse, manager, click, clear, listeners, statuses, originalStatuses,
    advance(ms: number) {
      now += ms;
      bar.paint();
    },
    overview: () => above.render(width).map(stripTerminalSequences),
    input: (data: string) => [...listeners].some(listener => listener(data)?.consume),
    submit(name: string) {
      const gate = Promise.withResolvers<void>();
      const id = manager.submit(name, undefined, () => gate.promise);
      return { ...gate, id, result: manager.tasks.find(task => task.taskId === id)!.result! };
    },
  };
}

test("every Pi Child status cell toggles the overview, but adjacent spaces do not", async t => {
  const { submit, click, overview, statuses } = setup(t);
  const start = visibleWidth(before) + 1;
  function checkStatus() {
    const end = start + visibleWidth(statuses.get("pi-workers")!);
    assert.notEqual(click(before, start - 1)?.handled, true);
    assert.notEqual(click(before, end)?.handled, true);
    for (let x = start; x < end; x++) {
      assert.equal(click(before, x, "press")?.handled, true);
      assert.deepEqual(overview(), []);
      assert.equal(click(before, x)?.handled, true);
      assert.ok(overview().length);
      click(before, x);
      assert.deepEqual(overview(), []);
    }
  }
  assert.equal(statuses.has("pi-workers"), false);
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

test("a clipped status remains clickable up to the footer ellipsis", t => {
  const { submit, click, overview } = setup(t);
  submit("running");
  const columns = visibleWidth(before) + 1 + 5 + 3;
  assert.notEqual(click(before, columns - 3, "click", columns)?.handled, true);
  assert.equal(click(before, columns - 4, "click", columns)?.handled, true);
  assert.match(overview().join("\n"), /running/);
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
  assert.equal(click(timer, 0, "press")?.handled, true);
  assert.deepEqual(overview(), [], "press alone does not toggle");
  assert.equal(click(timer)?.handled, true, "click on the task ID");
  const text = overview().join("\n");
  assert.match(text, /Running children/);
  assert.match(text, /active child/);
  assert.doesNotMatch(text, /queued child/);

  assert.equal(click(timer, visibleWidth(timer) - 1, "press")?.handled, true);
  assert.equal(overview().join("\n"), text);
  assert.equal(click(timer, visibleWidth(timer) - 1)?.handled, true, "click on the final timer digit");
  assert.deepEqual(overview(), []);
});

test("full prompts wrap by default and preserve blank lines and indentation", t => {
  const { submit, click, overview } = setup(t);
  submit("first\r\n\n  indented\n" + "界".repeat(100) + "\nlast");
  click("0:00");
  const lines = overview().slice(3);
  assert.match(lines[0], /#1  first\s+0:00/);
  assert.equal(lines[1].trim(), "");
  assert.equal(lines[2], "       indented");
  assert.equal(lines.slice(3, -1).map(line => line.trim()).join(""), "界".repeat(100));
  assert.equal(lines.at(-1)?.trim(), "last");
});

test("a short terminal scrolls by rendered line through all prompts", t => {
  const { tui, above, manager, submit, click, overview } = setup(t);
  tui.terminal.rows = 10;
  manager.configure({ ...manager.limits, concurrency: 3 });
  submit("first\n\x1b[2J" + "界".repeat(100));
  submit("second");
  submit("third");
  click("#1 0:00");
  const lines = overview();
  assert.equal(lines.length, 5);
  assert.match(lines[3], /first\s+0:00/);
  const wheel = (wheelDelta: number) => above.handleMouse({ type: "wheel", wheelDelta, button: "none",
    x: 1, y: 3, screenX: 1, screenY: 3, width, height: lines.length, shift: false, alt: false, ctrl: false });
  let wrapped = "";
  for (let i = 0; i < 3; i++) {
    assert.ok(above.render(width).every(line => !/[\r\n]|\x1b\[2J/.test(line) && visibleWidth(line) <= width));
    wrapped += overview()[4].trim();
    wheel(1);
  }
  assert.equal(wrapped, "界".repeat(100));
  assert.match(overview()[4], /second/);
  wheel(1);
  assert.match(overview()[4], /third/);
  wheel(-1);
  assert.match(overview()[4], /second/);
});

test("an open overview tracks running children as queued work starts", async t => {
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
  assert.match(overview().join("\n"), /working now/);
  assert.doesNotMatch(overview().join("\n"), /waiting next|already done|already failed/);
  advance(2_000);
  assert.match(overview().find(line => line.includes("working now")) ?? "", /0:02/);

  running.resolve();
  await running.result;
  assert.match(overview().join("\n"), /waiting next/);
  assert.doesNotMatch(overview().join("\n"), /working now|already done|already failed/);
  advance(1_000);
  next.resolve();
  await manager.collect(true);
  assert.deepEqual(overview(), []);
  const finalTimer = `#${next.id} 0:01`;
  assert.equal(click(finalTimer, 3, "press")?.handled, true);
  assert.deepEqual(overview(), []);
  assert.equal(click(finalTimer, 3)?.handled, true);
  const history = overview().join("\n");
  assert.match(history, /Finished children  4/);
  assert.match(history, /already done\s+0:00/);
  assert.match(history, /already failed\s+0:00/);
  assert.match(history, /working now\s+0:02/);
  assert.match(history, /waiting next\s+0:01/);
  advance(10_000);
  assert.equal(overview().join("\n"), history);
  assert.equal(click(finalTimer)?.handled, true);
  assert.deepEqual(overview(), []);
});

test("finished totals align beside runtimes, wrap safely and survive a snapshot", async t => {
  const { manager, advance, above, click } = setup(t);
  manager.submit("Check the session restore logic", undefined, async (_, record) => {
    advance(83_000);
    record(Promise.resolve(8412));
  });
  manager.submit("Trace a timeout in the child runner", undefined, async (_, record) => {
    advance(601_000);
    record(Promise.resolve(18760));
    throw new Error("failed after a turn");
  });
  await manager.collect(true);
  const snapshot = await manager.snapshot();
  const rows = (cols: number) => above.render(cols).map(stripTerminalSequences).slice(3);
  click("#2 10:01");
  const wide = rows(72);
  assert.equal(wide.length, 2);
  assert.match(wide[0], /8,412 tokens   1:23$/);
  assert.match(wide[1], /18,760 tokens  10:01$/);
  assert.equal(wide[0].indexOf("tokens"), wide[1].indexOf("tokens"));
  assert.match(rows(58).join("\n"), /18,760 tok  10:01/);
  for (const cols of [16, 24, 43, 58, 72]) {
    assert.ok(above.render(cols).every(line => visibleWidth(line) <= cols));
    assert.equal(rows(cols).join("\n").match(/1:23/g)?.length, 1);
  }
  manager.restore(JSON.parse(JSON.stringify(snapshot)));
  assert.deepEqual(rows(72), wide);
  manager.restore({ ...snapshot, tasks: snapshot.tasks.map(task => ({ ...task, tokens: "bad" })) });
  assert.match(rows(72)[0], /logic\s+1:23$/);
});

test("the single finished timer reopens after Escape and clears with the request", async t => {
  const { manager, overview, submit, advance, click, input } = setup(t);
  const child = submit("one child");
  advance(3000);
  child.resolve();
  await manager.collect(true);
  click("0:03");
  assert.match(overview().join("\n"), /one child\s+0:03/);
  assert.equal(input(escape), true);
  assert.deepEqual(overview(), []);
  click("0:03");
  assert.match(overview().join("\n"), /one child/);
  manager.newRequest();
  assert.deepEqual(overview(), []);
  assert.equal(input(escape), false);
  click("0:03");
  assert.match(overview().join("\n"), /one child/);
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
