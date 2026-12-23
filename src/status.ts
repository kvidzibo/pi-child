import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { Manager } from "./manager.ts";

// Pi sorts status keys lexically. Keep this after pi-context.
const key = "pi-workers";
// Move one of the three dots clockwise per frame within a single terminal cell.
const frames = "⡡⠥⠬⢌⢊⢒⡒⡑";

export function footer(ui: ExtensionUIContext, manager: Manager) {
  let timer: NodeJS.Timeout | undefined;
  let frame = 0;
  function paint() {
    const counts = { running: 0, queued: 0, completed: 0, failed: 0 };
    for (const task of manager.tasks) counts[task.state]++;
    const { running, queued, completed, failed } = counts;
    if (running && !timer) timer = setInterval(() => {
      frame = (frame + 1) % frames.length;
      paint();
    }, 80);
    if (!running) {
      clearInterval(timer);
      timer = undefined;
      frame = 0;
    }
    const { theme } = ui;
    const parts = [
      manager.tasks.length && theme.fg("accent", theme.bold(running ? frames[frame] : "∴")),
      running && theme.fg("accent", `${running}/${manager.limits.concurrency}`),
      queued && theme.fg("warning", `${theme.bold("◕")} ${queued}`),
      completed && theme.fg("success", `${theme.bold("✔")} ${completed}`),
      failed && theme.fg("error", `${theme.bold("✘")} ${failed}`),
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
