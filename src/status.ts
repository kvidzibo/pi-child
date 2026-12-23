import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { Manager } from "./manager.ts";

// Pi sorts status keys lexically. Keep this after pi-context.
const key = "pi-workers";
// Comet traces a 4×4 perimeter. Blank Braille cells keep every frame two columns wide.
const frames = ["⠈⠉", "⠀⠙", "⠀⠸", "⠀⢰", "⠀⣠", "⢀⣀", "⣀⡀", "⣄⠀", "⡆⠀", "⠇⠀", "⠋⠀", "⠉⠁"];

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
    if (!manager.tasks.length) return ui.setStatus(key, undefined);

    const { theme } = ui;
    const stat = (color: ThemeColor, icon: string, count: number) =>
      theme.fg(color, theme.bold(icon)) + " " + theme.fg("text", String(count));
    const parts = [
      running
        ? stat("accent", frames[frame], running) + theme.fg("dim", "/" + manager.limits.concurrency)
        : theme.fg("accent", theme.bold("∴")),
      queued && stat("warning", "◕", queued),
      completed && stat("success", "✔", completed),
      failed && stat("error", "✘", failed),
    ].filter(Boolean);
    // Pi collapses repeated ASCII spaces in the footer.
    ui.setStatus(key, parts.join("\u00a0\u00a0"));
  }
  return {
    paint,
    clear() {
      clearInterval(timer);
      ui.setStatus(key, undefined);
    },
  };
}
