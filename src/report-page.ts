import { getMarkdownTheme, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, Markdown, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { calls, cleanPrompt, duration, formatCost, leads, modelName, separator, states, type Task } from "./format.ts";

// One report at a time, in place of the prompt. Returns the child last shown.
export async function showReport(ui: ExtensionUIContext, listed: () => Task[], first: Task, signal: AbortSignal): Promise<Task> {
  if (signal.aborted) return first;
  return ui.custom<Task>((tui, theme, _keys, done) => {
    let task = first;
    let offset = 0, maxOffset = 0, size = 1;
    let prompt = false;
    let markdown: { task: Task; view: Markdown } | undefined;
    const muted = (text: string) => theme.fg("muted", text);
    const reports = (tasks = listed()) => tasks.filter(t => t.output).sort((a, b) => a.taskId - b.taskId);
    function close() { done(task); }
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted) close();

    function scroll(rows: number) {
      offset = Math.max(0, Math.min(maxOffset, offset + rows));
      tui.requestRender();
    }
    function body(width: number): readonly string[] {
      if (prompt) return wrapTextWithAnsi(cleanPrompt(task.name).trim(), width);
      const text = cleanPrompt(task.output ?? "").replace(/\r\n?/g, "\n");
      if (task.state !== "completed") return wrapTextWithAnsi(text, width);
      if (markdown?.task !== task) markdown = { task, view: new Markdown(text, 0, 0, getMarkdownTheme()) };
      return markdown.view.render(width);
    }
    function heading(tasks: Task[], width: number) {
      const list = reports(tasks);
      const [color, icon] = states[task.state];
      const id = theme.bold(`#${task.taskId}`) + "  " + theme.fg(color, `${icon} ${task.state}`);
      const stats = [
        task.startedAt !== undefined && task.finishedAt !== undefined && muted(duration(task.finishedAt - task.startedAt)),
        formatCost(theme, task),
        task.toolCalls !== undefined && muted(calls(task)),
        task.profile && muted(modelName(task.profile.model)),
      ].filter(Boolean).join(muted(separator));
      const place = muted(`${list.indexOf(task) + 1} of ${list.length}`);
      const line = stats ? id + muted(separator) + stats : id;
      const space = width - visibleWidth(place) - 2;
      const rows = visibleWidth(line) <= space ? [line] : [id, ...wrapTextWithAnsi(stats, width)];
      rows[0] = truncateToWidth(rows[0], Math.max(0, space), "…", true) + "  " + place;
      return [...rows, theme.bold(leads(tasks)(task))];
    }

    return {
      capturesViewportInput: true,
      invalidate() { markdown = undefined; },
      dispose() { signal.removeEventListener("abort", close); },
      handleInput(data) {
        if (isKeyRelease(data)) return;
        if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return close();
        const step = matchesKey(data, "left") ? -1 : matchesKey(data, "right") ? 1 : 0;
        if (step) {
          const list = reports();
          const next = list[list.indexOf(task) + step];
          if (!next) return;
          task = next;
          offset = 0;
          return tui.requestRender();
        }
        if (matchesKey(data, "p") || matchesKey(data, "shift+p")) {
          prompt = !prompt;
          offset = 0;
          return tui.requestRender();
        }
        const page = Math.max(1, size - 2);
        const rows = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1
          : matchesKey(data, "pageUp") ? -page : matchesKey(data, "pageDown") ? page : 0;
        if (rows) scroll(rows);
      },
      handleMouse(event) {
        if (event.type !== "wheel" || !event.wheelDelta) return;
        scroll(event.wheelDelta);
        return { handled: true };
      },
      render(width) {
        if (width < 1) return [];
        // Leave room for Pi's footer and adjacent prompt chrome.
        const height = Math.max(1, tui.terminal.rows - 5);
        const inset = width >= 12 ? " " : "";
        const inner = Math.min(140, width - 2 * inset.length);
        const fit = (line: string) => inset + truncateToWidth(line, inner, "…");
        const rule = theme.fg("dim", "─".repeat(width));
        const head = heading(listed(), inner).map(fit);
        const keys = ([["←→", "child"], ["↑↓ PgUp/PgDn", "scroll"], ["P", prompt ? "report" : "prompt"], ["Esc", "back"]] as const)
          .map(([key, label]) => theme.fg("text", theme.bold(key)) + muted(" " + label));
        const help = visibleWidth(keys.join("   ")) <= inner ? [keys.join("   ")]
          : [[keys[0], keys[2], keys[3]].join("   "), keys[1]];
        const text = body(Math.max(2, inner));
        // Give up the frame before the text on a short terminal.
        const framed = height >= head.length + help.length + 7;
        size = Math.max(1, height - head.length - help.length - (framed ? 4 : 0));
        maxOffset = Math.max(0, text.length - size);
        offset = Math.min(offset, maxOffset);
        if (maxOffset) {
          const range = muted(`Lines ${offset + 1}–${offset + size} of ${text.length}`);
          const last = help.at(-1)!;
          const gap = inner - visibleWidth(last) - visibleWidth(range);
          if (gap >= 2) help[help.length - 1] = last + " ".repeat(gap) + range;
        }
        const page = text.slice(offset, offset + size).map(line => inset + truncateToWidth(line, inner, ""));
        const lines = framed ? [rule, ...head, inset + theme.fg("dim", "─".repeat(inner)), ...page, "", ...help.map(fit), rule]
          : [...head, ...page, ...help.map(fit)];
        // On a tiny terminal, the way back matters most.
        return lines.length <= height ? lines : [...lines.slice(0, height - 1), fit(keys[3])];
      },
    };
  });
}
