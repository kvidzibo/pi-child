import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { Manager } from "./manager.ts";

// Pi sorts status keys lexically. Keep this after pi-context.
const key = "pi-workers";
const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

export function footer(ui: ExtensionUIContext, manager: Manager) {
  let timer: NodeJS.Timeout | undefined;
  let frame = 0;
  function paint() {
    const counts = { running: 0, queued: 0, completed: 0, failed: 0 };
    for (const task of manager.tasks) counts[task.state]++;
    const { running, queued, completed, failed } = counts;
    if (running && !timer) timer = setInterval(paint, 140);
    if (!running) {
      clearInterval(timer);
      timer = undefined;
    }
    const parts = [
      running && ui.theme.fg("accent", frames[frame++ % frames.length] + " ⑂ " + running + "/" + manager.limits.concurrency),
      queued && ui.theme.fg("warning", "◷ " + queued),
      completed && ui.theme.fg("success", "✓ " + completed),
      failed && ui.theme.fg("error", "✗ " + failed),
    ].filter(Boolean);
    ui.setStatus(key, parts.length ? parts.join("  ") : undefined);
  }
  return {
    paint,
    clear() {
      clearInterval(timer);
      ui.setStatus(key, undefined);
    },
  };
}
