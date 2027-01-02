import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { barLabels, defaultBar, example, type BarItem } from "./bar.ts";

const formats = ["off", "short", "long"] as const;
const names = { off: "Off", short: "Short", long: "Long" };
const controls = "↑↓ item   ←→ format   Alt+↑↓ (-/+) move";
const actions = ["R defaults   Enter save   Esc cancel", "R reset   ↵ save   Esc cancel", "↵ save Esc cancel", "Enter Esc"];
const sampleWidth = Math.max(...defaultBar.map(item => visibleWidth(example(item.id, "long"))));

export async function editBar(ui: ExtensionUIContext, current: BarItem[] | undefined,
  preview: (items: BarItem[]) => void, signal: AbortSignal): Promise<BarItem[] | undefined> {
  if (signal.aborted) return;
  const copy = (items: BarItem[]) => items.map(item => ({ ...item }));
  let items = copy(current ?? defaultBar);
  return ui.custom<BarItem[] | undefined>((tui, theme, _keys, done) => {
    let selected = 0;
    let offset = 0;
    let finished = false;
    let hits: { y: number; x: number; end: number; row: number; format?: BarItem["format"] }[] = [];
    let pressed: string | undefined;
    function dispose() {
      finished = true;
      signal.removeEventListener("abort", cancel);
    }
    function finish(value?: BarItem[]) {
      if (finished) return;
      dispose();
      done(value);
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
        if (matchesKey(data, "enter")) return finish(copy(items));
        if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return cancel();
        if (matchesKey(data, "r") || matchesKey(data, "shift+r")) {
          items = copy(defaultBar);
          selected = 0;
          preview(copy(items));
          return tui.requestRender();
        }
        const item = items[selected];
        if (!item) return;

        const move = matchesKey(data, "alt+up") || matchesKey(data, "-") ? -1
          : matchesKey(data, "alt+down") || matchesKey(data, "+") ? 1 : 0;
        const step = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1 : 0;
        const formatStep = matchesKey(data, "left") ? -1 : matchesKey(data, "right") ? 1 : 0;
        if (move) {
          const next = selected + move;
          if (next < 0 || next >= items.length) return;
          [items[selected], items[next]] = [items[next], item];
          selected = next;
        } else if (formatStep) {
          const format = formats[formats.indexOf(item.format) + formatStep];
          if (!format) return;
          items[selected] = { ...item, format };
        } else if (step) {
          const next = selected + step;
          if (next < 0 || next >= items.length) return;
          selected = next;
        } else return;
        if (move || formatStep) preview(copy(items));
        tui.requestRender();
      },
      handleMouse(event) {
        if (finished || event.button !== "left" || (event.type !== "press" && event.type !== "click")) return;
        const hit = hits.find(h => h.y === event.y && event.x >= h.x && event.x < h.end);
        // The list can scroll between press and click.
        const id = hit && `${items[hit.row].id} ${hit.format}`;
        if (event.type === "press") pressed = id;
        else {
          if (hit && id === pressed && (event.clickCount ?? 1) === 1) {
            selected = hit.row;
            if (hit.format && hit.format !== items[hit.row].format) {
              items[hit.row] = { ...items[hit.row], format: hit.format };
              preview(copy(items));
            }
            tui.requestRender();
          }
          pressed = undefined;
        }
        if (hit) return { handled: true };
      },
      render(width) {
        hits = [];
        if (width < 1) return [];
        // Leave room for Pi's footer and adjacent prompt chrome.
        const height = Math.max(1, tui.terminal.rows - 5);
        const gutter = width >= 22 ? 1 : 0;
        const pointer = width >= 10 ? 2 : 0;
        const contentWidth = width - gutter;
        const compact = width < 35;
        const cells = width >= 56 ? [9, 9, 9] : [4, 6, 5];
        const choiceWidth = compact ? 5 : cells.reduce((sum, cell) => sum + cell, 0);
        const available = contentWidth - pointer - choiceWidth;
        // Give spare label padding to the examples before truncating them.
        const labelWidth = compact ? Math.min(13, Math.max(0, available))
          : Math.min(22, Math.max(13, available - 2 - sampleWidth));
        const exampleWidth = available - labelWidth - 2;
        const fit = (value: string, size: number, pad = false) => truncateToWidth(value, size, "…", pad);
        const margin = " ".repeat(gutter);

        const title = height >= 3;
        const exitHelp = actions.find(text => visibleWidth(text) <= contentWidth) ?? actions.at(-1)!;
        const help = `${controls}   ${exitHelp}`;
        const fullHelp = visibleWidth(help) <= contentWidth ? [help] : [...wrapTextWithAnsi(controls, contentWidth), exitHelp];
        const hints = height < 2 ? [] : fullHelp.length <= height - Number(title) - Math.min(2, items.length)
          ? fullHelp : [exitHelp];
        const bodyHeight = height - Number(title) - hints.length;
        const rowCount = Math.min(items.length, bodyHeight);
        offset = Math.max(0, Math.min(offset, items.length - rowCount, selected));
        if (selected >= offset + rowCount && rowCount) offset = selected - rowCount + 1;

        // The same frame as the settings menu, when nothing has to give way.
        const framed = bodyHeight - rowCount >= 6;
        const top = framed ? [theme.fg("border", "─".repeat(width)), ""] : [];
        const lines: string[] = [];
        if (title) {
          const position = rowCount < items.length ? `  ${selected + 1}/${items.length}` : "";
          lines.push(margin + theme.fg("accent", theme.bold(fit("Pi Child · Bottom bar" + position, contentWidth))));
          if (bodyHeight - rowCount >= 2) lines.push("");
        }
        for (let index = offset; index < offset + rowCount; index++) {
          const item = items[index];
          const active = index === selected;
          const label = fit(barLabels[item.id], labelWidth - 1, true) + (labelWidth ? " " : "");
          const prefix = pointer ? active ? "→ " : "  " : "";
          const choices = compact ? theme.fg("accent", theme.bold(fit(names[item.format], Math.min(choiceWidth, contentWidth), exampleWidth > 0)))
            : formats.map((format, i) => {
              const name = names[format];
              const inset = Math.floor((cells[i] - name.length) / 2);
              const cell = fit(" ".repeat(inset) + name, cells[i], true);
              if (item.format !== format) return theme.fg("muted", cell);
              const chosen = theme.fg("accent", theme.bold(cell));
              return active ? chosen : theme.bg("selectedBg", chosen);
            }).join("");
          const sample = exampleWidth > 0 ? "  " + theme.fg("muted", fit(example(item.id, item.format), exampleWidth)) : "";
          const y = top.length + lines.length;
          const start = gutter + pointer + labelWidth;
          hits.push({ y, x: gutter, end: start, row: index });
          // A narrow row only shows the current format. Click it for the next one.
          if (compact) hits.push({ y, x: start, end: start + choiceWidth, row: index,
            format: formats[(formats.indexOf(item.format) + 1) % formats.length] });
          else formats.forEach((format, i) => {
            const x = start + cells.slice(0, i).reduce((sum, cell) => sum + cell, 0);
            hits.push({ y, x, end: x + cells[i], row: index, format });
          });
          const row = theme.fg(active ? "accent" : "text", prefix + label) + choices + sample;
          lines.push(margin + (active ? theme.bg("selectedBg", fit(row, contentWidth, true)) : row));
        }
        if (hints.length && bodyHeight > rowCount) lines.push("");
        lines.push(...hints.map(hint => margin + theme.fg("muted", fit(hint, contentWidth))));
        return framed ? [...top, ...lines, ...top.toReversed()] : lines;
      },
    };
  }, { blocked: { kind: "question", message: "Bottom bar" } });
}
