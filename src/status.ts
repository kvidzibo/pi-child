import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { duration, overview, statusMark } from "./overview.ts";
import { defaultBar, formatItem, tierIcon, type BarId, type BarItem } from "./bar.ts";
import { footerIcons } from "./footer-icon.ts";
import { saveView } from "./config.ts";
import { defaultView } from "./view.ts";
import type { Manager, Tier } from "./manager.ts";
import { addPrice, type Price } from "./usage.ts";

// Pi sorts status keys lexically. Keep this after pi-context.
const key = "pi-workers";

type ChildTier = Tier | undefined;

function capacity(theme: ExtensionUIContext["theme"], running: number, limit: number, long: boolean, slots: string) {
  const width = Math.min(limit, 12);
  const ratio = long ? theme.fg("text", String(running)) + theme.fg("dim", "/" + limit) : "";
  if (slots) return long ? slots + " " + ratio : slots;
  if (long && limit > width) return ratio;

  // Scale large limits without showing an empty or full meter for partial use.
  // A limit lowered below the current running count also counts as full.
  const occupied = running === 0 ? 0 : running >= limit ? width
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
    const running: ChildTier[] = [], queued: ChildTier[] = [];
    let warnings = 0;
    let active: Manager["tasks"][number] | undefined;
    let warned: typeof active;
    for (const task of manager.tasks) {
      if (task.state === "queued") queued.push(task.tier);
      // FIFO admission makes the first running child the longest-running one.
      if (task.state === "running") {
        running.push(task.tier);
        active ??= task;
        if (task.activity?.warning) {
          warned ??= task;
          warnings++;
        }
      }
    }
    if (running.length && !timer) timer = setInterval(paint, 1000);
    if (!running.length) {
      clearInterval(timer);
      timer = undefined;
    }

    const { theme } = ui;
    const stat = (color: ThemeColor, icon: string, count: number) =>
      icons.render(theme, color, icon) + " " + theme.fg("text", String(count));
    function counts(byTier: Record<Tier | "unknown", number>, color: ThemeColor) {
      return (["light", "standard", "unknown"] as const).flatMap(tier => {
        const count = byTier[tier];
        return count ? [stat(color, tier === "unknown" ? "∴" : tierIcon[tier], count)] : [];
      }).join(" ");
    }
    function tally(tiers: ChildTier[]) {
      const byTier = { light: 0, standard: 0, unknown: 0 };
      for (const tier of tiers) byTier[tier ?? "unknown"]++;
      return byTier;
    }
    const limit = manager.limits.concurrency;
    const now = performance.now();
    const timed = active ?? lastFinished;
    const taskColor = timed?.state === "completed" ? "success" : timed?.state === "failed" ? "error" : "accent";
    const values: Partial<Record<BarId, string>> = {};
    const total = running.length + queued.length + completed + failed;
    const enabled = (id: BarId) => layout.find(item => item.id === id && item.format !== "off");
    // Leading warnings don't displace the pinned indicator or idle slots.
    const first = layout.find(item => item.format !== "off" && item.id !== "warnings");
    const pinned = first?.id === "indicator";
    const meter = enabled("running");
    if (meter && (running.length || first === meter)) {
      const tiered = running.some(Boolean);
      const individual = tiered && limit <= 12 && running.length <= limit;
      let slots = "";
      if (individual) {
        slots = running.map((tier, i) => icons.render(theme, "accent", tier ? tierIcon[tier] : "∴", i % 2 === 1)).join("") +
          theme.fg("dim", "\u00a0▫".repeat(limit - running.length));
      } else if (tiered) {
        // Aggregated slots could imply the wrong tier when limits change.
        slots = counts(tally(running), "accent");
      }
      const value = capacity(theme, running.length, limit, meter.format === "long", slots);
      // The first slot is the timed child. Keep the group together and don't
      // draw that child twice when Indicator is the first enabled item.
      if (pinned && individual) values.indicator = formatItem(meter, value);
      else values.running = value;
    }
    if (total || pinned) values.indicator ??= icons.render(theme, taskColor, timed?.tier ? tierIcon[timed.tier] : "∴");
    if (total) {
      // Older snapshots can include finished children without individual rows.
      const totals = { light: 0, standard: 0, unknown: total - manager.allTasks.length };
      const price: Price = { partial: totals.unknown > 0 };
      for (const task of manager.allTasks) {
        totals[task.tier ?? "unknown"]++;
        // Queued (including cancelled in queue) and not-yet-reported turns
        // have no recorded spend. Finished legacy rows may lack a price.
        if (task.startedAt === undefined || (task.state === "running" && task.cost === undefined && !task.partial)) continue;
        addPrice(price, task);
      }
      values.total = counts(totals, "muted");
      if (price.cost !== undefined) {
        values.cost = theme.fg("muted", "≈") + theme.fg("text", "$" + price.cost.toFixed(3)) +
          (price.partial ? theme.fg("warning", " partial") : "");
      }
    }
    if (timed?.startedAt !== undefined) {
      if (total > 1) values.taskId = theme.fg(taskColor, "#" + timed.taskId);
      const elapsed = (timed.finishedAt ?? now) - timed.startedAt;
      values.elapsed = theme.fg(taskColor, duration(elapsed));
    }
    const warning = enabled("warnings");
    if (warning && warned?.activity) {
      const { label, since, timeoutMinutes } = warned.activity;
      const more = warnings > 1 ? ` +${warnings - 1}` : "";
      const timeout = warning.format === "long" ? ` (${timeoutMinutes}m timeout)` : "";
      values.warnings = theme.fg("warning",
        `⚠ #${warned.taskId}${more} ${truncateToWidth(label, 20, "…")} ${duration(now - since)}${timeout}`);
    }
    // Avoid repeating the same phase, but keep it visible if warnings are off.
    const activity = enabled("activity");
    if (activity && active?.activity && !(warning && active === warned)) {
      const { label, since } = active.activity;
      const time = activity.format === "long" ? " " + duration(now - since) : "";
      values.activity = theme.fg("muted", truncateToWidth(label, 20, "…") + time);
    }
    if (queued.length) values.queued = queued.some(Boolean)
      ? icons.render(theme, "warning", "◕") + " " + counts(tally(queued), "warning")
      : stat("warning", "◕", queued.length);
    if (completed) values.completed = stat("success", "✔", completed);
    if (failed) values.failed = stat("error", "✘", failed);

    const parts: { id: BarId; text: string }[] = [];
    for (const item of layout) {
      if (item.format === "off") continue;
      const value = values[item.id];
      if (value) parts.push({ id: item.id, text: formatItem(item, value) });
    }
    priced = parts.some(part => part.id === "cost");
    function join(tight: boolean) {
      let text = "";
      let previous: BarId | undefined;
      for (const part of parts) {
        const { id } = part;
        const compact = tight || (previous === "indicator" && (id === "total" || id === "taskId" || id === "elapsed")) ||
          (previous === "taskId" && id === "elapsed") || (previous === "elapsed" && id === "activity");
        // Pi collapses ASCII spaces. Tighten gaps before sacrificing any fields.
        const gap = !text ? "" : compact ? " " : "\u00a0\u00a0";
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
    panel.setFooterVisible(!!text);
    ui.setStatus(key, text ? statusMark + text + statusMark : undefined);
  }
  paint();
  return {
    paint,
    close: panel.close,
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
