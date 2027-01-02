import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, isKeyRelease, isKeyRepeat, replaceControlCharacters, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export interface SettingRow {
  label: string;
  value: string;
  hint: string;
  action: "open" | "edit" | "save" | "select" | "switch";
  note?: string;
  gap?: boolean;
}

// Prefer breaking model IDs at separators, without inserting spaces into the ID.
function wrapValue(value: string, width: number) {
  const lines = [""];
  for (const part of value.split(/(?<=[-/])/)) {
    if (visibleWidth(lines.at(-1)! + part) <= width) lines[lines.length - 1] += part;
    else {
      if (!lines.at(-1)) lines.pop();
      lines.push(...wrapTextWithAnsi(part, width));
    }
  }
  return lines;
}

// Pi's terminal UI ignores the placeholder of ui.input(), so name the current
// number in the title. An empty answer keeps it.
export async function inputNumber(ui: ExtensionUIContext, label: string, current: number, signal: AbortSignal, hint = "") {
  const value = await ui.input(`${label}  ·  now ${current}${hint && "  ·  " + hint}`, String(current), { signal });
  return value?.trim() || undefined;
}

interface MenuOptions {
  title?: string;
  // The row to start on.
  start?: number;
  // What Esc does.
  exit?: string;
  repair?: boolean;
}

// The same rows as a menu in the terminal, or as a plain list elsewhere.
export async function selectRow(ctx: ExtensionContext, rows: SettingRow[], signal: AbortSignal, options: MenuOptions = {}) {
  if (ctx.mode === "tui") return selectSetting(ctx.ui, rows, signal, options);
  const choices = rows.map(row => (row.label.padEnd(27) + row.value + (row.note ? "   " + row.note : "")).trimEnd());
  const choice = await ctx.ui.select(options.title ?? "Pi Child", choices, { signal });
  const index = choice === undefined ? -1 : choices.indexOf(choice);
  return index < 0 ? undefined : index;
}

export async function selectSetting(ui: ExtensionUIContext, rows: SettingRow[], signal: AbortSignal,
  { title: section = "Settings", start = 0, exit: leave = "close", repair = false }: MenuOptions = {}): Promise<number | undefined> {
  if (signal.aborted || !rows.length) return;
  const values = rows.map(row => replaceControlCharacters(row.value + (row.note ? "   " + row.note : "")));
  const longest = Math.max(...values.map(visibleWidth));
  return ui.custom<number | undefined>((tui, theme, _keys, done) => {
    let selected = Math.max(0, Math.min(start, rows.length - 1));
    let pressed: number | undefined;
    let finished = false;
    let targets = new Map<number, number>();
    let inset = 0;
    let span = 0;
    function dispose() {
      finished = true;
      signal.removeEventListener("abort", cancel);
    }
    function finish(index?: number) {
      if (finished) return;
      dispose();
      done(index);
    }
    function cancel() { finish(); }
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();

    return {
      capturesViewportInput: true,
      invalidate() {},
      dispose,
      handleInput(data) {
        if (finished || isKeyRelease(data)) return;
        const keys = getKeybindings();
        const step = keys.matches(data, "tui.select.up") || data === "k" ? -1
          : keys.matches(data, "tui.select.down") || data === "j" ? 1 : 0;
        if (!step) {
          if (isKeyRepeat(data)) return;
          if (keys.matches(data, "tui.select.confirm") || data === "\n") return finish(selected);
          if (keys.matches(data, "tui.select.cancel")) cancel();
          return;
        }
        if (!rows[selected + step]) return;
        selected += step;
        tui.requestRender();
      },
      handleMouse(event) {
        if (finished || event.button !== "left") return;
        const index = targets.get(event.y);
        const hit = event.x >= inset && event.x < inset + span ? index : undefined;
        // Resizing can move another action (including repair) under the pointer.
        if (event.type === "press") {
          pressed = hit;
          return hit === undefined ? undefined : { handled: true, render: false };
        }
        if (event.type !== "click") return;
        const activate = hit !== undefined && hit === pressed && (event.clickCount ?? 1) === 1;
        pressed = undefined;
        if (!activate) return;
        finish(hit);
        return { handled: true };
      },
      render(width) {
        targets = new Map();
        if (width < 1) return [];
        const height = Math.max(1, tui.terminal.rows - 3); // Pi footer and statuses
        inset = width >= 12 ? 1 : 0;
        const available = width - 2 * inset;
        // Two pointer cells, 27 label cells, and two spare cells after a long value.
        span = Math.min(available, Math.max(72, Math.min(available - 1, 31 + longest)));
        const pointer = span >= 5 ? 2 : 0;
        const stacked = span < 12;
        const column = stacked ? 0 : Math.min(27, Math.floor((span - pointer) * 0.6));
        const labelWidth = stacked ? span - pointer : column - (column === 27 ? 3 : 1);
        const valueWidth = span - pointer - column;
        const margin = " ".repeat(inset);
        const muted = (text: string) => theme.fg("muted", text);
        const key = (text: string) => theme.fg("text", theme.bold(text));
        const body: { line: string; index: number }[] = [];
        rows.forEach((row, index) => {
          if (row.gap) body.push({ line: "", index: -1 });
          const active = selected === index;
          const labels = wrapTextWithAnsi(row.label, labelWidth);
          const parts = wrapValue(values[index], valueWidth - (span >= 72 ? 2 : 0));
          if (stacked) parts.unshift(...labels);
          for (let i = 0; i < Math.max(labels.length, parts.length); i++) {
            const arrow = !pointer ? "" : active && !i ? theme.fg("accent", "→ ") : "  ";
            const label = stacked ? "" : truncateToWidth(labels[i] ?? "", column, "…", true);
            let value = parts[i] ?? "";
            if (row.note && value.endsWith(row.note)) value = value.slice(0, -row.note.length) + muted(row.note);
            if (row.action === "switch" || row.note) value = theme.fg("success", value);
            const text = active ? theme.bg("selectedBg", theme.bold(arrow + theme.fg("text",
              label + truncateToWidth(value, valueWidth, "…", true))))
              : arrow + theme.fg("text", label) + theme.fg(value === "Not set" ? "muted" : "accent", value);
            body.push({ line: margin + truncateToWidth(text, span), index });
          }
        });

        const current = rows[selected];
        const title = theme.fg("accent", theme.bold("Pi Child")) + muted(" · " + section);
        const heading = !repair ? title : (available >= 33 ? title + "   " : "") + theme.fg("warning", "Repair mode");
        const action = key("Enter") + muted(" " + current.action);
        const exit = key("Esc") + muted(" / ") + key("Ctrl+C") + muted(" " + (repair ? "cancel" : leave));
        const help = key("↑↓") + muted(" navigate   ") + action + "   " + exit;
        const keys = visibleWidth(help) <= available ? help : action + "  " + key("Esc");
        const fit = (text: string) => margin + truncateToWidth(text, available);
        const hints = wrapTextWithAnsi(current.hint, available);
        const top = height >= 4 ? [fit(heading)] : [];
        const bottom = height >= 2 ? [fit(keys)] : [];
        const rules = height >= 9;
        const room = height - top.length - bottom.length - (rules ? 2 : 0);
        if (hints.length <= room - Math.min(3, body.length)) bottom.unshift(...hints.map(line => fit(muted(line))));
        if (rules) {
          const rule = theme.fg("border", "─".repeat(width));
          if (height >= top.length + bottom.length + body.length + 6) {
            top.unshift("");
            top.push("");
            bottom.unshift("");
            bottom.push("");
          }
          top.unshift(rule);
          bottom.push(rule);
        }
        const count = height - top.length - bottom.length;
        const lines = body.length <= count ? body : body.filter(row => row.index >= 0);
        const first = lines.findIndex(row => row.index === selected);
        const selectedHeight = lines.findLastIndex(row => row.index === selected) - first + 1;
        const above = Math.max(0, Math.floor((count - selectedHeight) / 2));
        let start = Math.max(0, Math.min(lines.length - count, first - above));
        // Don't start a short viewport with an orphaned value continuation.
        while (start > 0 && start < first && lines[start - 1].index === lines[start].index) start++;
        const visible = lines.slice(start, start + count);
        visible.forEach(({ index }, i) => { if (index >= 0) targets.set(top.length + i, index); });
        return [...top, ...visible.map(row => row.line), ...bottom];
      },
    };
  }, { blocked: { kind: "question", message: "Pi Child settings" } });
}
