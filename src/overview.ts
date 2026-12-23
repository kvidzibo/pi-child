import { FooterComponent, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Container, isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import type { Manager } from "./manager.ts";

// Zero-width delimiters identify our status even beside identical status text.
export const statusMark = "\u2062";
const key = "pi-child-overview";
const colors = { running: "accent", queued: "warning", completed: "success", failed: "error" } as const;

export function cleanPrompt(text: string) {
  return stripTerminalSequences(text).replace(/\t/g, "    ").replace(/(?![\r\n])\p{Cc}/gu, "");
}

export function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function overview(ui: ExtensionUIContext, manager: Manager) {
  let open = false;
  ui.setWidget(key, tui => {
    // setStatus is text-only. Listen on the footer container, leaving the built-in
    // footer and its own handlers (e.g. pi-context) in place.
    const bottom = tui.children.at(-1);
    if (!(bottom instanceof Container)) return { render: () => [], invalidate() {} };
    let offset = 0;
    let maxOffset = 0;
    const dock: Component = bottom;
    const previous = dock.handleMouse;
    const click: Component["handleMouse"] = function (event) {
      if ((event.type === "press" || event.type === "click") && event.button === "left"
          && bottom.children[0] instanceof FooterComponent) {
        const line = bottom.render(event.width)[event.y];
        const [before, status, after] = line?.split(statusMark) ?? [];
        if (status) {
          const start = visibleWidth(before);
          // If Pi clipped our closing mark, exclude the footer’s trailing "...".
          const end = start + visibleWidth(status) - (after === undefined ? 3 : 0);
          if (event.x >= start && event.x < end) {
            // Claim the press so fullscreen text selection cannot swallow a rapid second click.
            if (event.type === "press") return { handled: true };
            offset = 0;
            open = !open;
            return { handled: true };
          }
        }
      }
      return previous?.call(bottom, event);
    };
    dock.handleMouse = click;
    const unsubscribe = ui.onTerminalInput(data => {
      if (!open || isKeyRelease(data) || !matchesKey(data, "escape") || tui.hasOverlay()) return;
      // Pi swaps the prompt out for non-overlay dialogs. Let them and the
      // editor's autocomplete menu handle Escape before the overview.
      const slot = tui.children.at(-3);
      const prompt = slot instanceof Container && slot.children[0];
      if (!prompt || !("getText" in prompt) || !("onSubmit" in prompt) || typeof prompt.onSubmit !== "function") return;
      if ("isShowingAutocomplete" in prompt && typeof prompt.isShowingAutocomplete === "function"
          && prompt.isShowingAutocomplete()) return;
      open = false;
      tui.requestRender();
      return { consume: true };
    });
    return {
      invalidate() {},
      dispose() {
        unsubscribe();
        if (dock.handleMouse === click) dock.handleMouse = previous;
      },
      handleMouse(event) {
        if (event.type !== "wheel" || !event.wheelDelta || !maxOffset) return;
        offset = Math.max(0, Math.min(maxOffset, offset + Math.sign(event.wheelDelta)));
        return { handled: true };
      },
      render(width) {
        if (!open) return [];
        const { theme } = ui;
        const tasks = [
          ...manager.tasks.filter(t => t.state === "running"),
          ...manager.tasks.filter(t => t.state === "queued"),
          ...manager.allTasks.filter(t => t.state === "completed" || t.state === "failed").reverse(),
        ];
        // Keep the editor and timer reachable even with a large concurrency limit.
        const size = Math.max(1, Math.floor(tui.terminal.rows / 2) - 3);
        const now = performance.now();
        const row = (left: string, right: string) => {
          const space = width - visibleWidth(right) - 2;
          if (space < 1) return truncateToWidth(right, width);
          return truncateToWidth(left, space, "…", true) + " " + right;
        };
        const times = tasks.map(task => task.startedAt === undefined ? "" : duration((task.finishedAt ?? now) - task.startedAt));
        const timeWidth = times.reduce((max, time) => Math.max(max, time.length), 0);
        const lines: string[] = [];
        for (const [index, task] of tasks.entries()) {
          // One extra line is enough to enable scrolling; don't wrap the entire history.
          if (lines.length > offset + size) break;
          const label = ` #${task.taskId}  ${task.state.padEnd(9)}  `;
          const id = theme.fg(colors[task.state], label);
          const elapsed = times[index] ? theme.fg("muted", times[index]) : "";
          const tokens = task.tokens === undefined || task.finishedAt === undefined ? "" :
            theme.fg("success", task.tokens.toLocaleString("en-US")) + theme.fg("muted", width < 64 ? " tok" : " tokens");
          const stats = tokens ? tokens + "  " + theme.fg("muted", times[index].padStart(timeWidth)) : elapsed;
          const available = width - label.length - visibleWidth(stats) - 2;
          // Preserve line breaks for wrapping, but never render terminal controls.
          const prompt = cleanPrompt(task.name);
          if (available < (tokens ? 8 : 2)) {
            if (available >= 0) lines.push(row(id, stats));
            else {
              lines.push(truncateToWidth(id, width));
              if (tokens && visibleWidth(stats) > width) lines.push(truncateToWidth(tokens, width), truncateToWidth(elapsed, width));
              else if (stats) lines.push(truncateToWidth(stats, width));
            }
            for (const line of wrapTextWithAnsi(prompt, Math.max(2, width))) lines.push(truncateToWidth(line, width));
          } else {
            const [first, ...rest] = wrapTextWithAnsi(prompt, available);
            lines.push(row(id + first, stats));
            const indent = " ".repeat(label.length);
            for (const line of rest) lines.push(truncateToWidth(indent + line, width));
          }
        }
        maxOffset = Math.max(0, lines.length - size);
        offset = Math.min(offset, maxOffset);
        const count = tasks.length + (maxOffset ? "  ↕" : "");
        return [theme.fg("dim", "─".repeat(width)),
          row(theme.bold(" Children") + theme.fg("accent", `  ${count}`), theme.fg("muted", "Esc  close")), "",
          ...lines.slice(offset, offset + size)];
      },
    };
  });
  return {
    close() { open = false; },
    clear() { ui.setWidget(key, undefined); },
  };
}
