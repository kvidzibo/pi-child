import { FooterComponent, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Container, isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import type { Manager } from "./manager.ts";

// Zero-width delimiters identify our status even beside identical status text.
export const statusMark = "\u2062";
const key = "pi-child-overview";
const states = {
  running: ["accent", "●"], queued: ["warning", "○"],
  completed: ["success", "✓"], failed: ["error", "×"],
} as const;

export function cleanPrompt(text: string) {
  return stripTerminalSequences(text).replace(/\t/g, "    ").replace(/(?![\r\n])\p{Cc}/gu, "");
}

export function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function compactTokens(tokens: number) {
  return tokens < 1000 ? String(tokens) : Number((tokens / 1000).toFixed(1)) + "k";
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
          ...manager.tasks.filter(t => t.activity?.warning),
          ...manager.tasks.filter(t => t.state === "running" && !t.activity?.warning),
          ...manager.tasks.filter(t => t.state === "queued"),
          ...manager.allTasks.filter(t => t.state === "completed" || t.state === "failed").reverse(),
        ];
        // Keep the editor and timer reachable even with a large concurrency limit.
        const size = Math.max(1, Math.floor(tui.terminal.rows / 2) - 3);
        const now = performance.now();
        const inset = width >= 4 ? " " : "";
        const contentWidth = Math.min(140, Math.max(2, width - 2 * inset.length));
        const divider = inset + theme.fg("dim", "─".repeat(Math.min(width, contentWidth)));

        // Align usage next to the statuses, independent of the terminal's right edge.
        const elapsedMs = (task: Manager["tasks"][number]) =>
          task.startedAt === undefined ? undefined : (task.finishedAt ?? now) - task.startedAt;
        let statusWidth = 0, longest = 0, mostTokens = 0;
        for (const task of tasks) {
          const icon = states[task.state][1];
          statusWidth = Math.max(statusWidth, visibleWidth(`#${task.taskId}  ${icon} ${task.state}`));
          longest = Math.max(longest, elapsedMs(task) ?? 0);
          mostTokens = Math.max(mostTokens, task.tokens ?? 0);
        }
        const timeWidth = duration(longest).length;
        const tokenWidth = mostTokens.toLocaleString("en-US").length;
        const separator = theme.fg("muted", "  ·  ");
        const lines: string[] = [];
        for (const task of tasks) {
          // One extra line is enough to enable scrolling; don't wrap the entire history.
          if (lines.length) lines.push(divider);
          if (lines.length > offset + size) break;
          const [color, icon] = states[task.state];
          const id = theme.fg("muted", `#${task.taskId}`) + "  " + theme.fg(color, `${icon} ${task.state}`);
          const ms = elapsedMs(task);
          const elapsed = ms === undefined ? "" : duration(ms).padStart(timeWidth);
          const tokens = task.tokens === undefined || task.finishedAt === undefined ? "" :
            task.tokens.toLocaleString("en-US").padStart(tokenWidth) + (width < 64 ? " tok" : " tokens");
          const { activity, context } = task;
          const stats: string[] = [];
          if (elapsed) stats.push(activity?.warning
            ? theme.fg("warning", `${elapsed}/${activity.timeoutMinutes}m`) : theme.fg("muted", elapsed));
          if (tokens) stats.push(theme.fg("muted", tokens));
          if (activity) {
            const phase = `${activity.label} ${duration(now - activity.since)}`;
            stats.push(activity.warning ? theme.fg("warning", `⚠ ${phase}`) : theme.fg("accent", phase));
          }
          if (context) {
            const { tokens: used, contextWindow } = context;
            const percent = Math.round(100 * used / contextWindow);
            stats.push(theme.fg("muted", `ctx ${compactTokens(used)}/${compactTokens(contextWindow)} (${percent}%)`));
          }
          const usage = separator + stats.join(separator);
          if (stats.length && statusWidth + visibleWidth(usage) <= contentWidth) {
            lines.push(inset + truncateToWidth(id, statusWidth, "", true) + usage);
          } else {
            const stacked = stats.length ? id + "\n" + stats.join("  ") : id;
            for (const line of wrapTextWithAnsi(stacked, contentWidth)) {
              lines.push(truncateToWidth(inset + line, width));
            }
          }

          // Emphasize the opening thought without turning a whole paragraph bold.
          const prompt = wrapTextWithAnsi(cleanPrompt(task.name), contentWidth);
          const first = prompt.findIndex(line => line.trim());
          if (first >= 0) {
            const lead = prompt[first].split(/(?<=[.!?])\s/u, 1)[0];
            prompt[first] = theme.bold(lead) + prompt[first].slice(lead.length);
          }
          for (const line of prompt) lines.push(truncateToWidth(inset + line, width));
        }
        maxOffset = Math.max(0, lines.length - size);
        offset = Math.min(offset, maxOffset);
        const count = tasks.length + (maxOffset ? "  ↕" : "");
        const title = theme.bold("Children") + theme.fg("accent", `  ${count}`);
        const close = theme.fg("muted", "Esc  close");
        const space = contentWidth - visibleWidth(close) - 1;
        const header = space < 1 ? truncateToWidth(close, width) :
          inset + truncateToWidth(title, space, "…", true) + " " + close;
        return [theme.fg("dim", "─".repeat(width)), header, "", ...lines.slice(offset, offset + size)];
      },
    };
  });
  return {
    close() { open = false; },
    clear() { ui.setWidget(key, undefined); },
  };
}
