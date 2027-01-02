import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { initTheme, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { showChildren } from "../src/children-dialog.ts";
import { Manager } from "../src/manager.ts";
import { defaultView, type View } from "../src/view.ts";

const up = "\x1b[A", down = "\x1b[B", right = "\x1b[C", enter = "\r", escape = "\x1b", pageDown = "\x1b[6~";
const settle = () => new Promise(resolve => setImmediate(resolve));
initTheme("dark", false);

function setup(t: TestContext, view: View = defaultView) {
  const manager = new Manager<unknown>({ concurrency: 2, launches: 20, timeoutMinutes: 10 }, () => {});
  const terminal = { rows: 60 };
  const theme = {
    fg: (_: string, value: string) => value, bold: (value: string) => value,
    bg: (_: string, value: string) => `\x1b[44m${value}\x1b[49m`,
  } as ExtensionUIContext["theme"];
  let dialog: (Component & { dispose?(): void }) | undefined;
  const ui = {
    custom: <T>(factory: (tui: TUI, theme: ExtensionUIContext["theme"], keys: never, done: (value: T) => void) => NonNullable<typeof dialog>) =>
      new Promise<T>(resolve => {
        const opened = dialog = factory({ terminal, requestRender() {} } as unknown as TUI, theme, undefined as never, value => {
          if (dialog !== opened) return;
          dialog = undefined;
          opened.dispose?.();
          resolve(value);
        });
      }),
  } as unknown as ExtensionUIContext;
  const controller = new AbortController();
  t.after(() => controller.abort());
  const screen = (width = 120) => dialog!.render(width).map(stripTerminalSequences).map(line => line.trimEnd());
  return {
    manager, terminal, controller, screen, render: (width: number) => dialog!.render(width),
    get opened() { return !!dialog; },
    open: () => showChildren(ui, manager, view, controller.signal),
    selected: () => /^ → (#\d+)/m.exec(screen().join("\n"))?.[1],
    press: (...keys: string[]) => keys.forEach(key => { screen(); dialog!.handleInput!(key); }),
    click(label: string, nth = 0) {
      const lines = screen();
      const y = lines.findIndex(line => line.includes(label) && nth-- === 0);
      assert.notEqual(y, -1, label);
      const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(label))) + 1;
      for (const type of ["press", "click"]) dialog?.handleMouse!({ type, button: "left", x, y, clickCount: 1 } as TuiMouseEvent);
    },
  };
}

test("the keyboard list opens reports and prompts, and comes back to the same place", async t => {
  const { manager, open, press, screen, selected } = setup(t);
  for (const id of [1, 2, 3]) manager.submit(`Finished ${id}. More.`, undefined, async () => ({ text: `Report ${id}` }));
  await manager.collect(true);
  manager.submit("Running. All of it.", undefined, () => new Promise(() => {}), { model: "a/b", thinking: "low" });
  const closed = open();
  assert.equal(selected(), "#4");
  assert.match(screen()[1], /Children  4 +↑↓ child   Enter prompt   W wrap up   Esc close$/);
  press(enter);
  assert.match(screen().join("\n"), /All of it\.  \[ less \]/);
  press(enter, up, down);
  assert.equal(selected(), "#3");
  assert.match(screen()[1], /Enter report/);
  press("w", "k");
  assert.equal(manager.tasks.find(task => task.taskId === 4)?.wrapRequested, undefined);
  press(enter);
  await settle();
  assert.match(screen().join("\n"), /#3  ✓ completed[\s\S]*3 of 3[\s\S]*Report 3/);
  press("\x1b[D", escape);
  await settle();
  assert.equal(selected(), "#3", "the same place in the list");
  press(escape);
  await closed;
});

test("W and K act on the selected child only, with the same question as in the list", async t => {
  const { manager, open, press, click, screen, selected } = setup(t, { ...defaultView, model: false, thinking: false });
  const stopped = (signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  manager.submit("First.", undefined, stopped);
  const second = Promise.withResolvers<void>();
  manager.submit("Second.", undefined, () => second.promise);
  const closed = open();
  press(down, "k");
  assert.doesNotMatch(screen().join("\n"), /now\?/, "first ask it to wrap up");
  press("w");
  assert.match(screen()[2], /Asked #2 to wrap up/);
  assert.equal(manager.tasks[0].wrapRequested, undefined);
  press("K");
  assert.match(screen().join("\n"), /Kill #2 now\? Edits remain\.  \[ Cancel \]  \[ Kill #2 \]/);
  press(enter);
  assert.match(screen()[2], /Kill canceled/);
  press("k", right);
  second.resolve();
  await settle();
  press(enter);
  assert.equal(manager.tasks[1].state, "completed");
  assert.match(screen()[2], /#2 had already ended/);
  assert.equal(selected(), "#2", "the selection follows its child");
  assert.doesNotMatch(screen().join("\n"), /now\?/);

  click("[ Ask to wrap up ]");
  assert.equal(selected(), "#1");
  click("[ Kill… ]");
  click("[ Cancel ]");
  click("[ Kill… ]");
  click("[ Kill #1 ]");
  await settle();
  assert.match(screen().join("\n"), /#1 killed[\s\S]*→ #1  ⊘ cancelled[\s\S]*Killed by you/);
  click("[ read report ]");
  await settle();
  assert.match(screen().join("\n"), /Killed by user\./);
  press(escape);
  await settle();

  const third = Promise.withResolvers<void>();
  manager.submit("Third.", undefined, () => third.promise);
  click("[ Ask to wrap up ]");
  click("[ Kill… ]");
  third.resolve();
  await settle();
  click("Esc close");
  await closed;
});

test("the selected child is always in view, at any size", async t => {
  const { manager, open, press, screen, render, selected, terminal, controller } = setup(t);
  for (let i = 1; i <= 12; i++) manager.submit(`Child ${i}. ${"text ".repeat(300)}`, undefined, async () => {});
  await manager.collect(true);
  const closed = open();
  terminal.rows = 20;
  for (const id of ["#12", "#11", "#10", "#9"]) {
    assert.equal(selected(), id);
    press(down);
  }
  press(pageDown, pageDown);
  const seen = selected();
  assert.ok(seen && Number(seen.slice(1)) < 8, seen);
  press(down);
  assert.equal(selected(), "#" + (Number(seen.slice(1)) - 1));
  press(enter);
  assert.match(screen()[3], /→/, "a long prompt starts at the top");
  for (const rows of [8, 20, 60]) {
    terminal.rows = rows;
    for (const width of [1, 3, 11, 24, 40, 90, 170]) {
      const lines = render(width);
      assert.ok(lines.length <= Math.max(4, rows / 2) + 1 && lines.every(line => visibleWidth(line) <= width), `${width}×${rows}`);
    }
  }
  terminal.rows = 20;
  assert.match(screen(40).slice(0, 3).join("\n"), /Esc close\n Enter prompt   PgUp/, "keys without room move to the next line");
  controller.abort();
  await closed;
});
