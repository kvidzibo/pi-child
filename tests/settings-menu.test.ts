import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { selectSetting, type SettingRow } from "../src/settings-menu.ts";

const model = "engineering-gateway/qwen/qwen3-coder-480b-a35b-instruct-2025-07-23-fp8";
const rows: SettingRow[] = [
  { label: "Model", value: "openai/gpt-5.4-mini", hint: "Choose a model.", action: "open" },
  { label: "Thinking", value: "medium", hint: "Choose a level.", action: "select" },
  { label: "Max concurrent children", value: "5", hint: "Change concurrency.", action: "edit", gap: true },
  { label: "Max launches per request", value: "12", hint: "Change launches.", action: "edit" },
  { label: "Child timeout (minutes)", value: "30", hint: "Change timeout.", action: "edit" },
  { label: "Stall detection", value: "On", hint: "Configure stalls.", action: "open" },
  { label: "Pi Context", value: "Default", hint: "Change context.", action: "open", gap: true },
  { label: "Bottom bar", value: "Default", hint: "Change the bar.", action: "open" },
  { label: "Children list", value: "Default", hint: "Filter the list.", action: "open" },
];
const up = "\x1b[A", down = "\x1b[B";
const theme = {
  fg: (color: string, value: string) => `\x1b[${color === "border" ? 36 : 35}m${value}\x1b[39m`,
  bg: (color: string, value: string) => {
    assert.equal(color, "selectedBg");
    return `\x1b[44m${value}\x1b[49m`;
  },
  bold: (value: string) => `\x1b[1m${value}\x1b[22m`,
} as ExtensionUIContext["theme"];

function open(items = rows, repair = false, signal = new AbortController().signal) {
  const terminal = { rows: 43 };
  let component: Component | undefined;
  const tui = { terminal, requestRender() {} } as unknown as TUI;
  const ui = {
    custom<T>(factory: Parameters<ExtensionUIContext["custom"]>[0]) {
      return new Promise<T>(resolve => {
        const created = factory(tui, theme, {} as never, value => resolve(value as T));
        assert(!(created instanceof Promise));
        component = created;
      });
    },
  } as ExtensionUIContext;
  const result = selectSetting(ui, items, repair, signal);
  return {
    result, terminal, component,
    press: (...keys: string[]) => keys.forEach(key => component?.handleInput?.(key)),
    plain: (width: number) => component!.render(width).map(stripTerminalSequences),
    mouse: (type: string, x: number, y: number) => component!.handleMouse?.({ type, button: "left", x, y } as TuiMouseEvent),
  };
}

test("guided layout uses inset columns, blank groups, outer rules and a bounded highlight", async () => {
  const menu = open();
  for (const width of [75, 253]) {
    const raw = menu.component!.render(width);
    const lines = raw.map(stripTerminalSequences);
    assert.equal(lines.length, 20);
    assert(raw[0].startsWith("\x1b[36m"));
    assert.equal(lines[0], "─".repeat(width));
    assert.equal(lines.at(-1), lines[0]);
    assert.equal(lines[2], " Pi Child · Settings");
    assert.equal(lines[4], " → Model".padEnd(30) + rows[0].value.padEnd(43));
    assert(raw[4].startsWith(" \x1b[44m"));
    assert.equal(lines[6], "");
    assert.equal(lines[8], "   Max launches per request   12");
    assert.equal(lines[11], "");
    assert.equal(lines[16], " Choose a model.");
    assert.equal(lines[17], " ↑↓ navigate   Enter open   Esc / Ctrl+C close");
  }
  menu.press(up, "j", "k", down, "\x1b[1;1:3B");
  assert(menu.plain(75).some(line => line.includes("Enter select")));
  menu.press(down);
  assert(menu.plain(75).some(line => line.includes("Enter edit")));
  menu.press(...rows.map(() => down), "\r");
  assert.equal(await menu.result, rows.length - 1);
});

test("wraps and highlights model IDs at the value column; click targets follow continuation lines", async () => {
  const menu = open([{ ...rows[0], value: model }, ...rows.slice(1)]);
  const wide = menu.plain(253);
  assert.equal(wide[4], " → Model".padEnd(30) + model + "  ");
  menu.press(down);
  const narrow = menu.plain(75);
  assert.equal(narrow[4], "   Model".padEnd(30) + "engineering-gateway/qwen/qwen3-coder-");
  assert.equal(narrow[5], " ".repeat(30) + "480b-a35b-instruct-2025-07-23-fp8");
  assert.equal(menu.mouse("click", 0, 4), undefined);
  assert.equal(menu.mouse("click", 32, 7), undefined);
  assert(menu.mouse("press", 32, 5)?.handled);
  menu.plain(253);
  assert.equal(menu.mouse("click", 32, 5), undefined);
  menu.plain(75);
  assert(menu.mouse("press", 32, 5)?.handled);
  assert(menu.mouse("click", 32, 5)?.handled);
  assert.equal(await menu.result, 0);
});

test("repair mode displays save, group gap, and cancellation help", async () => {
  const menu = open([{ label: "Save repaired settings", value: "", action: "save", hint: "Replace settings." },
    { ...rows[0], value: "Not set", gap: true }, ...rows.slice(1)], true);
  const lines = menu.plain(75);
  assert.equal(lines[2], " Pi Child · Settings   Repair mode");
  assert.equal(lines[4].trimEnd(), " → Save repaired settings");
  assert.equal(lines[5], "");
  assert.equal(lines[6], "   Model".padEnd(30) + "Not set");
  assert(lines.some(line => line.includes("Enter save   Esc / Ctrl+C cancel")));
  menu.press(up, "\r");
  assert.equal(await menu.result, 0);
});

test("narrow and short terminals keep the selection visible and Unicode labels separate from values", async () => {
  const label = "模型設定".repeat(5);
  const menu = open([{ ...rows[0], label, value: "模型-123" }, ...rows.slice(1)]);
  const normal = menu.plain(75);
  assert.equal(normal[4].trimEnd(), " → " + label.slice(0, 12) + "   模型-123");
  assert.equal(normal[5].trimEnd(), "   " + label.slice(12));
  for (const height of [1, 6, 9, 11, 16, 24]) {
    menu.terminal.rows = height;
    for (const width of [1, 2, 5, 11, 12, 14, 21, 35, 56, 74, 75, 150]) {
      const lines = menu.component!.render(width);
      assert(lines.length > 0 && lines.length <= Math.max(1, height - 3));
      assert(lines.every(line => visibleWidth(line) <= width), `${width}×${height}`);
      assert(lines.some(line => line.includes("\x1b[44m")), `${width}×${height}`);
    }
  }
  menu.terminal.rows = 9;
  menu.press(...rows.map(() => down));
  assert(menu.plain(45).some(line => line.includes("→ Children list")));
  menu.press(up, "\r");
  assert.equal(await menu.result, 7);
});

test("cancel, abort and key releases cannot activate a setting or leave abort listeners", async () => {
  for (const method of ["\x1b", "\x03", "abort"]) {
    const controller = new AbortController();
    const menu = open(rows, false, controller.signal);
    assert.equal(getEventListeners(controller.signal, "abort").length, 1);
    menu.press("\x1b[13;1:3u");
    if (method === "abort") controller.abort();
    else menu.press(method);
    menu.press("\r");
    assert.equal(await menu.result, undefined);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  }
  const menu = open(rows, false, AbortSignal.abort());
  assert.equal(menu.component, undefined);
  assert.equal(await menu.result, undefined);
});
