import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { duration, overview, statusMark } from "./overview.ts";
import { defaultBar, formatItem, type BarId, type BarItem } from "./bar.ts";
import { footerIcons } from "./footer-icon.ts";
import type { Manager } from "./manager.ts";

// Pi sorts status keys lexically. Keep this after pi-context.
const key = "pi-workers";

export function footer(ui: ExtensionUIContext, manager: Manager, layout: BarItem[] = defaultBar) {
  let timer: NodeJS.Timeout | undefined;
  const icons = footerIcons(ui);
  const panel = overview(ui, manager);
  function paint() {
    const { completed, failed, lastFinished } = manager;
    let running = 0, queued = 0;
    let active: Manager["tasks"][number] | undefined;
    for (const task of manager.tasks) {
      if (task.state === "queued") queued++;
      // FIFO admission makes the first running child the longest-running one.
      if (task.state === "running") {
        running++;
        active ??= task;
      }
    }
    if (running && !timer) timer = setInterval(paint, 1000);
    if (!running) {
      clearInterval(timer);
      timer = undefined;
    }

    const { theme } = ui;
    const stat = (color: ThemeColor, icon: string, count: number) =>
      icons.render(theme, color, icon) + " " + theme.fg("text", String(count));
    const timed = active ?? lastFinished;
    const taskColor = timed?.state === "completed" ? "success" : timed?.state === "failed" ? "error" : "accent";
    const values: Partial<Record<BarId, string>> = {};
    const total = running + queued + completed + failed;
    if (total) {
      values.indicator = icons.render(theme, taskColor, "∴");
      values.total = theme.fg("muted", "Σ") + " " + theme.fg("text", String(total));
    }
    if (timed?.startedAt !== undefined) {
      if (total > 1) values.taskId = theme.fg(taskColor, "#" + timed.taskId);
      const elapsed = (timed.finishedAt ?? performance.now()) - timed.startedAt;
      values.elapsed = theme.fg(taskColor, duration(elapsed));
    }
    if (running) {
      const limit = manager.limits.concurrency;
      const ratio = theme.fg("text", String(running)) + theme.fg("dim", "/" + limit);
      // Keep the meter one cell per slot. Limits can be arbitrarily large
      // or lowered below the number of children already running.
      const occupied = Math.min(running, limit);
      const meter = limit <= 12
        ? theme.fg("accent", "▪".repeat(occupied)) + theme.fg("dim", "▫".repeat(limit - occupied)) + " "
        : "";
      values.running = meter + ratio;
    }
    if (queued) values.queued = stat("warning", "◕", queued);
    if (completed) values.completed = stat("success", "✔", completed);
    if (failed) values.failed = stat("error", "✘", failed);

    let text = "";
    let previous: BarId | undefined;
    for (const item of layout) {
      const value = values[item.id];
      if (!value || item.format === "off") continue;
      // Group the total with the indicator and the ID with the timer. Pi collapses ASCII spaces.
      const compact = (previous === "indicator" && (item.id === "total" || item.id === "taskId" || item.id === "elapsed")) ||
        (previous === "taskId" && item.id === "elapsed");
      if (previous) text += compact ? " " : "\u00a0\u00a0";
      text += formatItem(item, value);
      previous = item.id;
    }
    if (!text) panel.close();
    ui.setStatus(key, text ? statusMark + text + statusMark : undefined);
  }
  paint();
  return {
    paint,
    setBar(items: BarItem[] = defaultBar) {
      layout = items;
      paint();
    },
    clear() {
      clearInterval(timer);
      ui.setStatus(key, undefined);
      panel.clear();
      icons.clear();
    },
  };
}
