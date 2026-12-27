import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { barLabels, defaultBar, example, type BarItem } from "../src/bar.ts";
import { editBar } from "../src/bar-editor.ts";

const keys = { up: "\x1b[A", down: "\x1b[B", left: "\x1b[D", right: "\x1b[C", altUp: "\x1b[1;3A", altDown: "\x1b[1;3B" };
const theme = {
  fg: (_color: string, value: string) => `\x1b[35m${value}\x1b[39m`,
  bg: (_color: string, value: string) => `\x1b[44m${value}\x1b[49m`,
  bold: (value: string) => `\x1b[1m${value}\x1b[22m`,
} as ExtensionUIContext["theme"];

function open(current?: BarItem[], signal = new AbortController().signal) {
  const terminal = { rows: 30 };
  let component: (Component & { dispose?(): void }) | undefined;
  let renders = 0;
  const tui = { terminal, requestRender: () => { renders++; } } as unknown as TUI;
  const ui = {
    custom<T>(factory: Parameters<ExtensionUIContext["custom"]>[0], options: Parameters<ExtensionUIContext["custom"]>[1]) {
      assert.equal(options?.overlay ?? false, false, "editor replaces the prompt inline");
      return new Promise<T>(resolve => {
        const created = factory(tui, theme, {} as never, result => resolve(result as T));
        assert(!(created instanceof Promise), "editor mounts synchronously");
        component = created;
      });
    },
  } as ExtensionUIContext;
  const previews: BarItem[][] = [];
  const result = editBar(ui, current, items => previews.push(items), signal);
  return {
    previews, terminal, result,
    get opened() { return !!component; },
    get renders() { return renders; },
    press: (...input: string[]) => input.forEach(key => component?.handleInput?.(key)),
    render: (width: number) => component!.render(width),
    plain: (width: number) => component!.render(width).map(stripTerminalSequences),
  };
}

const current: BarItem[] = [{ id: "running", format: "short" }, { id: "queued", format: "off" }, { id: "failed", format: "long" }];

test("shows inline choices and examples and previews only actual format changes", async () => {
  const editor = open(current);
  const initial = editor.plain(68);
  assert(initial.some(line => line.includes("Pi Child · Bottom bar")));
  assert(initial.some(line => /→ Running\s+Off\s+Short\s+Long\s+/.test(line) && line.includes(example("running", "short"))));
  assert(initial.some(line => /Queued\s+Off\s+Short\s+Long\s+—/.test(line)));
  assert(initial.some(line => line.includes("Enter save") && line.includes("Esc cancel")));
  editor.press(keys.up, keys.down, keys.left, keys.up, "\x1b[1;1:3C"); // Kitty Right release
  assert.equal(editor.previews.length, 0);
  assert.equal(editor.renders, 2);
  editor.press(keys.right, keys.right);
  assert.equal(editor.previews.length, 1);
  assert.equal(editor.previews[0][0].format, "long");
  assert(editor.plain(68).some(line => line.includes(example("running", "long"))));
  editor.press(keys.left, keys.left, "\r");
  const saved = await editor.result;
  assert.deepEqual(saved, [{ id: "running", format: "off" }, ...current.slice(1)]);
  assert.equal(editor.previews[0][0].format, "long", "earlier previews are snapshots");
  assert.equal(current[0].format, "short");
  assert.notEqual(saved?.[1], current[1]);
});

test("Cost follows Total by default and can be formatted and moved independently", async () => {
  const editor = open();
  assert(editor.plain(68).some(line => line.includes("Total") && line.includes("🪶 4 🤖 3")));
  editor.press(keys.down, keys.down, keys.down);
  assert(editor.plain(68).some(line => /→ Cost\s+Off\s+Short\s+Long\s+≈\$1\.284\s*$/.test(line)));
  editor.press(keys.right, keys.altUp);
  assert(editor.plain(68).some(line => line.includes("→ Cost") && line.includes("≈$1.284 cost")));
  editor.press(keys.left, keys.left);
  assert(editor.plain(68).some(line => /→ Cost.*—/.test(line)));
  editor.press("\r");
  assert.deepEqual(await editor.result, [...defaultBar.slice(0, 2), { id: "cost", format: "off" },
    { id: "total", format: "short" }, ...defaultBar.slice(4)]);
});

test("Total time starts off after Cost and previews both formats before moving", async () => {
  const editor = open();
  editor.press(...Array(4).fill(keys.down));
  assert(editor.plain(68).some(line => /→ Total time\s+Off\s+Short\s+Long\s+—/.test(line)));
  editor.press(keys.right);
  assert(editor.plain(68).some(line => /→ Total time.*Σ 4:23/.test(line)));
  assert.deepEqual(editor.previews[0][4], { id: "totalTime", format: "short" });
  editor.press(keys.right, keys.altUp);
  assert(editor.plain(68).some(line => /→ Total time.*Total time 4:23/.test(line)));
  editor.press("\r");
  assert.deepEqual(await editor.result, [...defaultBar.slice(0, 3), { id: "totalTime", format: "long" },
    { id: "cost", format: "short" }, ...defaultBar.slice(5)]);
});

test("Saved tokens previews the default short label, window percentage and off state", async () => {
  const editor = open();
  editor.press(...Array(5).fill(keys.down));
  assert(editor.plain(90).some(line => /→ Saved tokens.*≈45\.6k saved/.test(line)));
  editor.press(keys.right);
  assert(editor.plain(90).some(line => /→ Saved tokens.*≈45\.6k parent tokens saved \(17\.8%\)/.test(line)));
  editor.press(keys.left, keys.left, "\r");
  assert.deepEqual((await editor.result)?.[5], { id: "saved", format: "off" });
});

test("Warnings and Activity preview their timing details and move independently", async () => {
  const editor = open();
  assert(editor.plain(80).some(line => line.includes("→ Warnings") && line.includes("⚠ Tool: bash 1:05")));
  editor.press(keys.right, keys.altDown);
  assert(editor.plain(80).some(line => line.includes("→ Warnings") && line.includes("(8m timeout)")));
  editor.press(keys.left, keys.left, ...Array(7).fill(keys.down));
  assert(editor.plain(80).some(line => line.includes("→ Activity") && line.trimEnd().endsWith("Tool: bash")));
  editor.press(keys.right, keys.altUp);
  assert(editor.plain(80).some(line => line.includes("→ Activity") && line.includes("Tool: bash 0:08")));
  editor.press("\r");
  const saved = await editor.result;
  assert.deepEqual(saved?.[1], { id: "warnings", format: "off" });
  assert.deepEqual(saved?.[7], { id: "activity", format: "long" });
  assert.deepEqual(saved?.[8], { id: "elapsed", format: "short" });
});

test("moves the selected item with Alt+arrows and fallback keys without wrapping", async () => {
  const editor = open(current);
  editor.press(keys.altUp, keys.altDown, keys.altDown, keys.altDown);
  assert.deepEqual(editor.previews.map(items => items.map(item => item.id)), [
    ["queued", "running", "failed"], ["queued", "failed", "running"],
  ]);
  editor.press("-", "+", keys.altUp, keys.left, "\r");
  assert.deepEqual(await editor.result, [current[1], { id: "running", format: "off" }, current[2]]);
  assert.equal(editor.previews.length, 6);
  assert.notEqual(editor.previews[0][1].format, editor.previews.at(-1)?.[1].format);
});

test("cancel and abort do not save or restore the preview", async () => {
  for (const method of ["\x1b", "\x03", "abort"]) {
    const controller = new AbortController();
    const abortListeners = () => getEventListeners(controller.signal, "abort").length;
    const editor = open(undefined, controller.signal);
    assert.equal(abortListeners(), 1);
    editor.press(keys.right);
    assert.equal(editor.previews.length, 1);
    const expected = defaultBar.map((item, index) => index === 0 ? { ...item, format: "long" } : item);
    assert.deepEqual(editor.previews[0], expected);
    if (method === "abort") controller.abort();
    else editor.press(method);
    assert.equal(await editor.result, undefined);
    assert.equal(abortListeners(), 0);
    editor.press(keys.left, "\r");
    assert.equal(editor.previews.length, 1);
  }
  const aborted = open(undefined, AbortSignal.abort());
  assert.equal(aborted.opened, false);
  assert.equal(await aborted.result, undefined);
});

test("scrolls to selection in a short terminal and fits narrow terminals after resize", async () => {
  const editor = open();
  editor.terminal.rows = 9;
  editor.press(...defaultBar.slice(1).map(() => keys.down));
  const last = barLabels[defaultBar.at(-1)!.id];
  const first = barLabels[defaultBar[0].id];
  const short = editor.plain(22);
  assert(short.length <= 4);
  assert(short.some(line => line.includes(`→ ${last}`) && line.includes("Short")));
  assert(!short.some(line => line.includes(first)));
  assert(short.some(line => line.includes("Enter save")));
  editor.terminal.rows = 30;
  assert(editor.plain(68).some(line => line.includes(first)));
  assert(editor.plain(68).some(line => line.includes(`→ ${last}`)));
  for (const rows of [1, 6, 7, 8, 9, 12, 30]) {
    editor.terminal.rows = rows;
    for (const width of [1, 5, 9, 10, 18, 22, 31, 34, 35, 55, 56, 68]) {
      const lines = editor.render(width);
      assert(lines.length > 0 && lines.length <= Math.max(1, rows - 5), `${width}×${rows}`);
      assert(lines.every(line => visibleWidth(line) <= width), `${width}×${rows}`);
    }
  }
  editor.press("\x1b");
  assert.equal(await editor.result, undefined);
});
