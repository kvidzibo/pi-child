import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { duration, overview, timerMark } from "./overview.ts";
import { footerIcons } from "./footer-icon.ts";
import type { Manager } from "./manager.ts";

// Pi sorts status keys lexically. Keep this after pi-context.
const key = "pi-workers";
// Comet traces a 4×4 perimeter. Blank Braille cells keep every frame two columns wide.
const frames = ["⠈⠉", "⠀⠙", "⠀⠸", "⠀⢰", "⠀⣠", "⢀⣀", "⣀⡀", "⣄⠀", "⡆⠀", "⠇⠀", "⠋⠀", "⠉⠁"];

export function footer(ui: ExtensionUIContext, manager: Manager) {
  let timer: NodeJS.Timeout | undefined;
  let frame = 0;
  const icons = footerIcons(ui);
  const panel = overview(ui, manager);
  function paint() {
    const counts = { running: 0, queued: 0, completed: 0, failed: 0 };
    let active: Manager["tasks"][number] | undefined;
    let last: Manager["tasks"][number] | undefined;
    for (const task of manager.tasks) {
      counts[task.state]++;
      // FIFO admission makes the first running child the longest-running one.
      if (task.state === "running") active ??= task;
      if (task.finishedAt !== undefined && task.finishedAt > (last?.finishedAt ?? -1)) last = task;
    }
    const { running, queued, completed, failed } = counts;
    if (running && !timer) timer = setInterval(() => {
      frame = (frame + 1) % frames.length;
      paint();
    }, 80);
    if (!running) {
      if (timer || !last) panel.close();
      clearInterval(timer);
      timer = undefined;
      frame = 0;
    }

    const { theme } = ui;
    const stat = (color: ThemeColor, icon: string, count: number) =>
      icons.render(theme, color, icon) + " " + theme.fg("text", String(count));
    const parts = [
      running
        // The inset Kitty spinner already has a gap; Braille still needs a space.
        ? icons.render(theme, "accent", frames[frame], " ") + theme.fg("text", String(running)) +
          theme.fg("dim", "/" + manager.limits.concurrency)
        : icons.render(theme, "accent", "∴"),
      queued && stat("warning", "◕", queued),
      completed && stat("success", "✔", completed),
      failed && stat("error", "✘", failed),
    ].filter(Boolean);
    const timed = active ?? last;
    if (timed?.startedAt !== undefined) {
      const id = manager.tasks.length > 1 ? `#${timed.taskId} ` : "";
      const elapsed = (timed.finishedAt ?? performance.now()) - timed.startedAt;
      const time = theme.fg("muted", id + duration(elapsed));
      parts.push(timerMark + time + timerMark);
    }
    // Pi collapses repeated ASCII spaces in the footer.
    ui.setStatus(key, parts.join("\u00a0\u00a0"));
  }
  paint();
  return {
    paint,
    clear() {
      clearInterval(timer);
      ui.setStatus(key, undefined);
      panel.clear();
      icons.clear();
    },
  };
}
