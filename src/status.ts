import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { duration, overview, statusMark } from "./overview.ts";
import { defaultBar, formatItem, type BarId, type BarItem } from "./bar.ts";
import { footerIcons } from "./footer-icon.ts";
import { saveView } from "./config.ts";
import { defaultView } from "./view.ts";
import type { Manager } from "./manager.ts";
import { addPrice, type Price } from "./usage.ts";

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
  let space = Infinity;
  let priced = false;
  const panel = overview(ui, manager, view, save, (width, builtin) => {
    if (!priced) return;
    // Share Pi's one status line without replacing its footer or assuming a
    // fixed width for adjacent extensions. Only repaint when our budget changes.
    // Measure beyond the current right edge to include trailing neighbors too.
    const [before, own, after] = builtin.render(width * 2)[2]?.split(statusMark) ?? [];
    if (!own) return;
    const available = width - visibleWidth(before) - visibleWidth(after ?? "");
    if (space !== available) {
      space = available;
      paint();
    }
  });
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
      const price: Price = { partial: manager.allTasks.length < total };
      for (const task of manager.allTasks) {
        // Queued (including cancelled in queue) and not-yet-reported turns
        // have no recorded spend. Finished legacy rows may lack a price.
        if (task.startedAt === undefined || (task.state === "running" && task.cost === undefined && !task.partial)) continue;
        addPrice(price, task);
      }
      if (price.cost !== undefined) {
        values.cost = theme.fg("muted", "≈") + theme.fg("text", "$" + price.cost.toFixed(3)) +
          (price.partial ? theme.fg("warning", " partial") : "");
      }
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

    const parts: { id: BarId; text: string }[] = [];
    for (const item of layout) {
      if (item.format === "off") continue;
      const value = item.id === "running" && running
        ? capacity(theme, running, manager.limits.concurrency, item.format === "long")
        : values[item.id];
      if (value) parts.push({ id: item.id, text: formatItem(item, value) });
    }
    // Lead with the affected ID even if the timer is hidden or Pi clips the right edge.
    let warning = "";
    if (warned?.activity) {
      const { label, since } = warned.activity;
      const more = warnings > 1 ? ` +${warnings - 1}` : "";
      warning = theme.fg("warning", `⚠ #${warned.taskId}${more} ${truncateToWidth(label, 20, "…")} ${duration(now - since)}`);
    }
    priced = parts.some(part => part.id === "cost");
    function join(tight: boolean) {
      let text = warning;
      let previous: BarId | undefined;
      for (const part of parts) {
        const { id } = part;
        const compact = tight || (previous === "indicator" && (id === "total" || id === "taskId" || id === "elapsed")) ||
          (previous === "taskId" && id === "elapsed");
        // Pi collapses ASCII spaces. Tighten gaps before sacrificing any fields.
        const gap = !text ? "" : compact ? " " : previous === "total" && id === "cost" ? theme.fg("muted", " · ") : "\u00a0\u00a0";
        // Don't show half a dollar amount or clip its partial-pricing qualifier.
        if (tight && id === "cost") {
          const reserve = part === parts.at(-1) ? 0 : 3; // Pi's truncation ellipsis
          if (visibleWidth(text + gap + part.text) + reserve > space) {
            if (!text && parts.length === 1) return "…";
            continue;
          }
        }
        text += gap + part.text;
        previous = id;
      }
      return text;
    }
    let text = join(false);
    if (priced && visibleWidth(text) > space) text = join(true);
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
