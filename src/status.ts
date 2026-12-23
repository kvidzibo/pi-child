import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { duration, overview, statusMark } from "./overview.ts";
import { defaultBar, formatItem, type BarId, type BarItem } from "./bar.ts";
import { footerIcons } from "./footer-icon.ts";
import { saveView } from "./config.ts";
import { defaultView } from "./view.ts";
import type { Manager } from "./manager.ts";

// Pi sorts status keys lexically. Keep this after pi-context.
const key = "pi-workers";

function capacity(theme: ExtensionUIContext["theme"], running: number, limit: number, long: boolean) {
  const width = Math.min(limit, 12);
  const ratio = long ? theme.fg("text", String(running)) + theme.fg("dim", "/" + limit) : "";
  if (long && limit > width) return ratio;

  // Scale large limits without showing an empty or full meter for partial use.
  // A limit lowered below the current running count also counts as full.
  const occupied = running >= limit ? width
    : Math.max(1, Math.min(width - 1, Math.round(running / limit * width)));
  const meter = theme.fg("accent", "▪".repeat(occupied)) + theme.fg("dim", "▫".repeat(width - occupied));
  return long ? meter + " " + ratio : meter;
}

export function footer(ui: ExtensionUIContext, manager: Manager, layout: BarItem[] = defaultBar,
  view = defaultView, save = saveView) {
  let timer: NodeJS.Timeout | undefined;
  const icons = footerIcons(ui);
  const panel = overview(ui, manager, view, save);
  function paint() {
    const { completed, failed, lastFinished } = manager;
    let running = 0, queued = 0, warnings = 0;
    let active: Manager["tasks"][number] | undefined;
    let warned: typeof active;
    for (const task of manager.tasks) {
      if (task.state === "queued") queued++;
      // FIFO admission makes the first running child the longest-running one.
      if (task.state === "running") {
        running++;
        active ??= task;
        if (task.activity?.warning) {
          warned ??= task;
          warnings++;
        }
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
    const now = performance.now();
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
      const elapsed = (timed.finishedAt ?? now) - timed.startedAt;
      values.elapsed = theme.fg(taskColor, duration(elapsed));
      if (active?.activity && !active.activity.warning) {
        values.elapsed += " " + theme.fg("muted", truncateToWidth(active.activity.label, 20, "…"));
      }
    }
    if (queued) values.queued = stat("warning", "◕", queued);
    if (completed) values.completed = stat("success", "✔", completed);
    if (failed) values.failed = stat("error", "✘", failed);

    let text = "";
    let previous: BarId | undefined;
    for (const item of layout) {
      if (item.format === "off") continue;
      const value = item.id === "running" && running
        ? capacity(theme, running, manager.limits.concurrency, item.format === "long")
        : values[item.id];
      if (!value) continue;
      // Group the total with the indicator and the ID with the timer. Pi collapses ASCII spaces.
      const compact = (previous === "indicator" && (item.id === "total" || item.id === "taskId" || item.id === "elapsed")) ||
        (previous === "taskId" && item.id === "elapsed");
      if (previous) text += compact ? " " : "\u00a0\u00a0";
      text += formatItem(item, value);
      previous = item.id;
    }
    // Lead with the affected ID even if the timer is hidden or Pi clips the right edge.
    if (warned?.activity) {
      const { label, since } = warned.activity;
      const more = warnings > 1 ? ` +${warnings - 1}` : "";
      const warning = `⚠ #${warned.taskId}${more} ${truncateToWidth(label, 20, "…")} ${duration(now - since)}`;
      text = theme.fg("warning", warning) + (text ? "\u00a0\u00a0" + text : "");
    }
    if (!text) panel.close();
    ui.setStatus(key, text ? statusMark + text + statusMark : undefined);
  }
  paint();
  return {
    paint,
    setView: panel.setView,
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
