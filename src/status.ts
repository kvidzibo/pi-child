import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { duration, formatCost, formatSavings } from "./format.ts";
import { overview, statusMark } from "./overview.ts";
import { defaultBar, formatItem, childIcon, type BarId, type BarItem } from "./bar.ts";
import { footerIcons } from "./footer-icon.ts";
import { saveView } from "./config.ts";
import { defaultView } from "./view.ts";
import type { Manager } from "./manager.ts";
import { addPrice, type Price } from "./usage.ts";

// Pi sorts status keys lexically. Keep this after pi-context.
const key = "pi-workers";

const blank = "\u00a0"; // Pi collapses ASCII spaces in setStatus.
const shortFields: BarId[] = ["running", "total", "cost", "elapsed"];
const alignRight = (text: string, width: number) => blank.repeat(Math.max(0, width - visibleWidth(text))) + text;

function shortBar(values: Partial<Record<BarId, string>>, space: number, trailing: number, warningWidth: number,
  layout: BarItem[]) {
  const { running, total, cost, elapsed, activity, warnings } = values;
  const lead = [running, total].filter(Boolean).join(" ");
  const time = elapsed ? " " + alignRight(elapsed, 5) : "";
  const coreWidth = visibleWidth(lead + time);
  // Give trailing neighbors space left after the meter, counts and time.
  // If they must clip, leave room for Pi's ellipsis as well.
  const remaining = space - coreWidth;
  if (total && elapsed && remaining < Math.min(trailing, 3)) {
    // Tighten the totals and clock before giving up elapsed time; never shrink the running slots.
    const counts = total.replaceAll(blank, "");
    const compact = [running, counts, elapsed].join(" ");
    if (visibleWidth(compact) + Math.min(trailing, 3) <= space) return compact;
    return [running, counts.replaceAll(" ", ""), elapsed].join(" ");
  }
  let spare = remaining - Math.min(trailing, Math.max(3, remaining));
  const priceWidth = 7;
  let price = cost ? alignRight(cost, priceWidth) : "";
  if (!price || visibleWidth(price) + 1 > spare) price = elapsed && spare > priceWidth ? blank.repeat(priceWidth) : "";
  let text = lead + (price ? " " + price : "") + time;
  if (price) spare -= visibleWidth(price) + 1;

  // Leave room for the warning before fitting activity, but keep the configured order.
  const alert = warnings && spare > warningWidth
    ? truncateToWidth(warnings, spare - 1, "…") : "";
  if (alert) spare -= visibleWidth(alert) + 1;
  const phase = activity && spare > 2 ? truncateToWidth(activity, spare - 1, "…") : "";
  for (const item of layout) {
    const extra = item.id === "activity" ? phase : item.id === "warnings" ? alert : "";
    if (extra) text += " " + extra;
  }
  return text;
}

export function footer(ui: ExtensionUIContext, manager: Manager, layout: BarItem[] = defaultBar,
  view = defaultView, save = saveView, parentWindow?: number) {
  let timer: NodeJS.Timeout | undefined;
  const icons = footerIcons(ui);
  let space = Infinity, trailing = 0;
  let fit = false;
  let status: string | undefined;
  const panel = overview(ui, manager, view, save, (width, builtin) => {
    if (!fit) return;
    // Use the actual pane width: other extensions can compact the preceding
    // text and even add footer rows. A wider probe only measures trailing
    // neighbors, including those clipped in the real row.
    const row = (columns: number) => builtin.render(columns).find(line => line.includes(statusMark))?.split(statusMark);
    const actual = row(width);
    const wide = actual?.[2] === "" ? actual : row(width * 2);
    if (!actual && !wide) return;
    const available = actual ? width - visibleWidth(actual[0]) : 0;
    const neighbors = visibleWidth(wide?.[2] ?? actual?.[2] ?? "");
    if (space !== available || trailing !== neighbors) {
      space = available;
      trailing = neighbors;
      paint();
    }
  });
  function paint() {
    const { completed, failed, finished, lastFinished } = manager;
    let running = 0, queued = 0;
    let warnings = 0;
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
    const warningIcon = () => icons.render(theme, "warning", "⚠");
    function stat(color: ThemeColor, icon: string, count: number, aligned = false) {
      const glyph = icons.render(theme, color, icon);
      return (aligned ? alignRight(glyph, 2) : glyph) + " " + theme.fg("text", String(count).padStart(aligned ? 2 : 1, blank));
    }
    const limit = manager.concurrency;
    const now = performance.now();
    const timed = active ?? lastFinished;
    const taskColor = timed?.state === "completed" ? "success" : timed?.state === "failed" ? "error" :
      timed?.state === "cancelled" ? "muted" : "accent";
    const values: Partial<Record<BarId, string>> = {};
    const total = running + queued + finished;
    const shown = layout.filter(item => item.format !== "off");
    const enabled = (id: BarId) => shown.find(item => item.id === id);
    // Leading warnings don't displace the pinned indicator or idle slots.
    const first = shown.find(item => item.id !== "warnings");
    const pinned = first?.id === "indicator";
    const meter = enabled("running");
    const fixedSlots = first === meter && meter?.format === "short" && limit <= 12;
    const aligned = fixedSlots && shown.length >= shortFields.length && shown.every((item, i) => item.format === "short" &&
      (i < shortFields.length ? item.id === shortFields[i] : item.id === "activity" || item.id === "warnings"));
    if (meter && (running || first === meter)) {
      const individual = (running > 0 || fixedSlots) && limit <= 12 && running <= limit;
      const slots = individual
        ? Array.from({ length: running }, (_, i) => {
          const icon = icons.render(theme, "accent", childIcon, i % 2 === 1);
          return fixedSlots ? alignRight(icon, 2) : icon;
        }).join("") + theme.fg("dim", (blank + "▫").repeat(limit - running))
        : running ? stat("accent", childIcon, running)
        // A capped long meter would contradict its ratio.
        : meter.format === "long" && limit > 12 ? "" : theme.fg("dim", "▫".repeat(Math.min(limit, 12)));
      const value = meter.format === "long"
        ? (slots && slots + " ") + theme.fg("text", String(running)) + theme.fg("dim", "/" + limit) : slots;
      // The first slot is the timed child. Keep the group together and don't
      // draw that child twice when Indicator is the first enabled item.
      if (pinned && individual) values.indicator = formatItem(meter, value);
      else values.running = value;
    }
    if (total || pinned) values.indicator ??= icons.render(theme, taskColor, childIcon);
    if (total) {
      // Older snapshots can include finished children without individual rows.
      const missing = total - manager.allTasks.length;
      const price: Price = { partial: missing > 0 };
      let totalMs: number | undefined;
      let saved: number | undefined;
      let incomplete = missing > 0;
      for (const task of manager.allTasks) {
        if (task.state !== "queued" && task.state !== "running") {
          // Until the parent has the report, the estimate is pending, not missing.
          if (task.estimatedContextSaved === undefined) incomplete ||= !task.result;
          else saved = (saved ?? 0) + task.estimatedContextSaved;
        }
        if (task.startedAt === undefined) continue;
        totalMs = (totalMs ?? 0) + ((task.finishedAt ?? now) - task.startedAt);
        // Not-yet-reported turns have no spend. Finished legacy rows may lack a price.
        if (task.state === "running" && task.cost === undefined && !task.partial) continue;
        addPrice(price, task);
      }
      values.total = stat("muted", childIcon, total, aligned);
      if (enabled("cost")) values.cost = formatCost(theme, price, warningIcon);
      const savings = enabled("saved");
      if (savings && saved !== undefined) {
        values.saved = formatSavings(theme, saved, savings.format === "long", parentWindow) +
          (incomplete ? " " + warningIcon() : "");
      }
      if (enabled("totalTime") && totalMs !== undefined) {
        values.totalTime = theme.fg("text", duration(totalMs)) + (missing > 0 ? " " + warningIcon() : "");
      }
    }
    if (timed?.startedAt !== undefined) {
      if (total > 1) values.taskId = theme.fg(taskColor, "#" + timed.taskId);
      const elapsed = (timed.finishedAt ?? now) - timed.startedAt;
      values.elapsed = theme.fg(taskColor, duration(elapsed));
    }
    const warning = enabled("warnings");
    let warningWidth = 0;
    if (warning && warned?.activity) {
      const { label, since, timeoutMinutes } = warned.activity;
      const child = `#${warned.taskId} `;
      const more = warnings > 1 ? ` +${warnings - 1}` : "";
      const timeout = warning.format === "long" ? ` (${timeoutMinutes}m timeout)` : "";
      const icon = warningIcon();
      const prefix = icon + (visibleWidth(icon) === 1 ? " " : "");
      warningWidth = visibleWidth(prefix + child + "…");
      values.warnings = prefix + theme.fg("warning", `${child}${truncateToWidth(label, 20, "…")} ${duration(now - since)}${timeout}${more}`);
    }
    // Avoid repeating the same phase, but keep it visible if warnings are off.
    const activity = enabled("activity");
    if (activity && active?.activity && !(warning && active === warned)) {
      const { label, since } = active.activity;
      const time = activity.format === "long" ? " " + duration(now - since) : "";
      values.activity = theme.fg("muted", truncateToWidth(label, 20, "…") + time);
    }
    if (queued) values.queued = stat("warning", "◕", queued);
    if (completed) values.completed = stat("success", "✔", completed);
    if (failed) values.failed = stat("error", "✘", failed);

    fit = aligned || !!values.cost || !!values.totalTime || !!values.saved;
    const text = aligned ? shortBar(values, space, trailing, warningWidth, shown) : customBar();
    panel.setFooterVisible(!!text);
    const next = text ? statusMark + text + statusMark : undefined;
    if (next !== status) {
      status = next;
      ui.setStatus(key, next);
    }

    function customBar() {
      const parts = shown.flatMap(item => {
        const value = values[item.id];
        return value ? [{ id: item.id, text: formatItem(item, value) }] : [];
      });
      const budget = space - trailing;
      const text = join(false);
      return fit && visibleWidth(text) > budget ? join(true) : text;

      function join(tight: boolean) {
        let text = "";
        let previous: BarId | undefined;
        for (const part of parts) {
          const { id } = part;
          const compact = tight || (previous === "indicator" && (id === "total" || id === "taskId" || id === "elapsed")) ||
            (previous === "taskId" && id === "elapsed") || (previous === "elapsed" && id === "activity");
          // Pi collapses ASCII spaces. Tighten gaps before sacrificing any fields.
          const gap = !text ? "" : compact ? " " : blank.repeat(2);
          // Keep each subtotal and its possible warning together.
          if (tight && (id === "cost" || id === "totalTime" || id === "saved")) {
            const reserve = part === parts.at(-1) ? 0 : 3; // Pi's truncation ellipsis
            if (visibleWidth(text + gap + part.text) + reserve > budget) {
              if (!text && part === parts.at(-1)) return "…";
              continue;
            }
          }
          text += gap + part.text;
          previous = id;
        }
        return text;
      }
    }
  }
  paint();
  return {
    paint,
    close: panel.close,
    setView: panel.setView,
    setWindow(window?: number) {
      parentWindow = window;
      paint();
    },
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
