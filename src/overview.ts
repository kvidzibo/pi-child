import { FooterComponent, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  Container, isKeyRelease, isKeyRepeat, matchesKey, stripTerminalSequences, truncateToWidth,
  visibleWidth, wrapTextWithAnsi, type Component,
} from "@earendil-works/pi-tui";
import type { Manager } from "./manager.ts";

// Zero-width delimiters identify our status even beside identical status text.
export const statusMark = "\u2062";
const key = "pi-child-overview";
const states = {
  running: ["accent", "●"], queued: ["warning", "○"],
  completed: ["success", "✓"], failed: ["error", "×"],
} as const;

type Task = Manager["tasks"][number];
type Action = { task: Task; op: "wrap" | "kill" | "cancel" | "confirm" };
type Target = Action | { op: "focus"; task?: undefined } | { op: "close"; task?: undefined };
type Hit = Target & { x: number; y: number; end: number };
const same = (a: Target | undefined, b: Target) => a?.op === b.op && a.task === b.task;
const actionable = (task: Task) => task.state === "running" && !task.killed;
const primary = (task: Task): Action => ({ task, op: task.wrapRequested ? "kill" : "wrap" });
const calls = ({ toolCalls = 0 }: Task) => `${toolCalls} tool call${toolCalls === 1 ? "" : "s"}`;
const outcome = (task: Task) => task.state === "completed" && task.wrapRequested ? "Wrapped up" :
  task.state === "failed" && task.killed ? "Killed by you" : "";
const separator = "  ·  ";

export function cleanPrompt(text: string) {
  return stripTerminalSequences(text).replace(/\t/g, "    ").replace(/(?![\r\n])\p{Cc}/gu, "");
}

export function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function compactTokens(tokens: number) {
  return tokens < 1000 ? String(tokens) : Number((tokens / 1000).toFixed(1)) + "k";
}

// Keep buttons as separate pieces until placement so hit boxes follow the
// actual layout, never matching button-like text in a prompt.
type Piece = string | { op: Action["op"]; label: string };
const span = (pieces: Piece[]) => pieces.reduce((n, p) => n + visibleWidth(typeof p === "string" ? p : p.label), 0);
const gap = (n: number) => " ".repeat(Math.max(0, n));

function liveRows(theme: ExtensionUIContext["theme"], task: Task, deciding: boolean, width: number,
  top: string, stacked: string, usageWidth: number): Piece[][] {
  const count = (calls(task) + (task.toolCalls === 1 ? " " : "")).padStart(14);
  // Reserve a context column while usage is unknown; a phase label can use that space.
  const prefix = top + theme.fg("muted", gap(usageWidth - visibleWidth(top)) + separator)
    + count + "    ";
  const requested = theme.fg("warning", "Wrap-up requested");
  const control = (op: Action["op"], label: string, compact: string) =>
    ({ op, label: visibleWidth(label) <= width ? label : truncateToWidth(compact, width, "") });
  const kill = control("kill", "[ Kill… ]", "Kill…");
  const controls: Piece[] = task.killed ? [theme.fg("error", "Killing…")] :
    !task.wrapRequested ? [control("wrap", "[ Ask to wrap up ]", "Wrap up")] :
    deciding ? [requested] : [requested, "  ", kill];
  const question = theme.fg("error", theme.bold(`Kill #${task.taskId} now?`)) + theme.fg("muted", " Edits remain.");
  const cancel = control("cancel", "[ Cancel ]", "Cancel");
  const confirm = control("confirm", `[ Kill #${task.taskId} ]`, `Kill #${task.taskId}`);
  const pair = [cancel, "  ", confirm];
  const decision = [question, "  ", ...pair];
  const inline = [prefix, ...(deciding ? decision : controls)];
  if (span(inline) <= width) return [inline];

  const rows: Piece[][] = [[stacked]];
  const space = width - count.length - span(controls);
  if (space > 0) {
    const indent = Math.min(3, space - 1);
    rows.push([gap(indent) + count + gap(space - indent), ...controls]);
  } else {
    rows.push([count.trim()]);
    if (span(controls) > width && controls.includes(kill)) rows.push([requested], [kill]);
    else rows.push([gap(width - span(controls)), ...controls]);
  }
  if (deciding) {
    if (span(decision) <= width) rows.push([gap(Math.min(2, width - span(decision))), ...decision]);
    else {
      rows.push([question]);
      if (span(pair) <= width) rows.push(pair);
      else rows.push([cancel], [confirm]);
    }
  }
  return rows;
}

export function overview(ui: ExtensionUIContext, manager: Manager) {
  let close: (() => void) | undefined;
  ui.setWidget(key, tui => {
    let open = false;
    // setStatus is text-only. Listen on the footer container, leaving the built-in
    // footer and its own handlers (e.g. pi-context) in place.
    const bottom = tui.children.at(-1);
    if (!(bottom instanceof Container)) return { render: () => [], invalidate() {} };
    let offset = 0, maxOffset = 0;
    let hits: Hit[] = [];
    let pressed: Target | undefined;
    let focus: Action | undefined;
    let running: Task[] = [], queued: Task[] = [];
    let notice = "";
    let timer: NodeJS.Timeout | undefined;
    const deciding = () => focus?.op === "cancel" || focus?.op === "confirm";
    function announce(text: string) {
      clearTimeout(timer);
      notice = text;
      if (text) timer = setTimeout(() => { notice = ""; tui.requestRender(); }, 6000).unref();
    }
    function toggle() {
      open = !open;
      offset = maxOffset = 0;
      focus = pressed = undefined;
      hits = [];
      running = queued = [];
      announce("");
    }
    close = () => { if (open) toggle(); };
    // Pi replaces the prompt for inline dialogs. Never take input away from a
    // dialog, overlay, or the editor's autocomplete menu.
    function available() {
      if (tui.hasOverlay()) return false;
      const slot = tui.children.at(-3);
      const prompt = slot instanceof Container && slot.children[0];
      if (!prompt || !("getText" in prompt) || !("onSubmit" in prompt) || typeof prompt.onSubmit !== "function") return false;
      if ("focused" in prompt && prompt.focused === false) return false;
      return !("isShowingAutocomplete" in prompt && typeof prompt.isShowingAutocomplete === "function"
        && prompt.isShowingAutocomplete());
    }
    function runningTasks() {
      return manager.tasks.filter(t => t.state === "running")
        .sort((a, b) => Number(!!b.activity?.warning) - Number(!!a.activity?.warning));
    }
    function choose(step = 0) {
      const list = runningTasks().filter(actionable);
      if (!list.length) return;
      const visible = hits.find(hit => hit.task && list.includes(hit.task));
      const index = focus ? list.indexOf(focus.task) : -1;
      const task = step && index >= 0 ? list[(index + step + list.length) % list.length] : visible?.task ?? list[0];
      focus = primary(task);
      announce("");
    }
    function activate(target: Target) {
      if (target.op === "close") {
        if (!focus || !deciding()) return toggle();
        target = { task: focus.task, op: "cancel" };
      }
      if (target.op === "focus") {
        if (!deciding()) choose();
        return;
      }
      const { task, op } = target;
      if (!actionable(task) || !manager.tasks.includes(task)) return;
      if (deciding()) {
        if (task !== focus?.task || !task.wrapRequested) return;
        if (op === "cancel") {
          focus = primary(task);
          announce(`Kill canceled. #${task.taskId} is still running.`);
        } else if (op === "confirm" && manager.kill(task.taskId)) {
          focus = undefined;
        }
      } else if (op === "wrap" && !task.wrapRequested && manager.requestWrapUp(task.taskId)) {
        focus = primary(task);
        announce(`Asked #${task.taskId} to wrap up. Still running.`);
      } else if (op === "kill" && task.wrapRequested) {
        focus = { task, op: "cancel" };
        announce("");
      }
    }
    const dock: Component = bottom;
    const previous = dock.handleMouse;
    const click: Component["handleMouse"] = function (event) {
      if ((event.type === "press" || event.type === "click") && event.button === "left"
          && bottom.children[0] instanceof FooterComponent && available()) {
        const line = bottom.render(event.width)[event.y];
        const [before, status, after] = line?.split(statusMark) ?? [];
        if (status) {
          const start = visibleWidth(before);
          // If Pi clipped our closing mark, exclude the footer’s trailing "...".
          const end = start + visibleWidth(status) - (after === undefined ? 3 : 0);
          if (event.x >= start && event.x < end) {
            // Claim the press so fullscreen text selection cannot swallow a rapid second click.
            if (event.type === "click") toggle();
            return { handled: true };
          }
        }
      }
      return previous?.call(bottom, event);
    };
    dock.handleMouse = click;
    const unsubscribe = ui.onTerminalInput(data => {
      if (!open || isKeyRelease(data)) return;
      if (!available()) {
        focus = pressed = undefined;
        return;
      }
      if (matchesKey(data, "escape")) {
        if (!isKeyRepeat(data)) activate({ op: "close" });
      } else if (matchesKey(data, "f2")) {
        if (!deciding()) choose();
      } else if (!focus) return;
      else if (matchesKey(data, "enter")) {
        if (!isKeyRepeat(data)) activate(focus);
      } else if (matchesKey(data, "up") || matchesKey(data, "down")) {
        if (!deciding()) choose(matchesKey(data, "up") ? -1 : 1);
      } else if (deciding() && (matchesKey(data, "left") || matchesKey(data, "right"))) {
        focus.op = matchesKey(data, "left") ? "cancel" : "confirm";
      } else {
        // Typing returns control (including the next Enter) to the editor.
        focus = undefined;
        tui.requestRender();
        return;
      }
      tui.requestRender();
      return { consume: true };
    });
    return {
      invalidate() {},
      dispose() {
        clearTimeout(timer);
        unsubscribe();
        if (dock.handleMouse === click) dock.handleMouse = previous;
      },
      handleMouse(event) {
        if (!open || !available()) return;
        if (event.type === "wheel" && event.wheelDelta && maxOffset) {
          if (!deciding()) {
            focus = undefined;
            offset = Math.max(0, Math.min(maxOffset, offset + Math.sign(event.wheelDelta)));
          }
          return { handled: true };
        }
        if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return;
        const hit = hits.find(h => h.y === event.y && event.x >= h.x && event.x < h.end);
        // Pi may redraw between press and click (including moving a different
        // child under the pointer). Require the same task object AND operation.
        if (event.type === "press") pressed = hit;
        else {
          if (hit && same(pressed, hit) && (event.clickCount ?? 1) === 1) activate(hit);
          pressed = undefined;
        }
        if (hit) return { handled: true };
      },
      render(width) {
        if (!open || width < 1) return [];
        const { theme } = ui;
        const finished = running.find(outcome);
        if (finished) {
          const started = queued.find(t => t.state === "running");
          announce([`#${finished.taskId} ${finished.killed ? "killed" : "wrapped up"}`, calls(finished),
            ...(started ? [`#${started.taskId} started`] : [])].join(separator));
        }
        running = runningTasks();
        queued = manager.tasks.filter(t => t.state === "queued");
        if (focus && (!running.includes(focus.task) || !actionable(focus.task) || !available())) focus = undefined;
        const tasks = [
          ...running, ...queued,
          ...manager.allTasks.filter(t => t.state === "completed" || t.state === "failed").reverse(),
        ];
        // Keep the editor and timer reachable even with a large concurrency limit.
        const size = Math.max(1, Math.floor(tui.terminal.rows / 2) - 3);
        const now = performance.now();
        const inset = width >= 4 ? " " : "";
        const contentWidth = Math.min(140, width - 2 * inset.length);
        const divider = inset + theme.fg("dim", "─".repeat(contentWidth));
        const muted = (text: string) => theme.fg("muted", text);
        const lines: string[] = [];
        hits = [];
        function row(text: string) {
          for (const line of wrapTextWithAnsi(text, Math.max(2, contentWidth))) {
            lines.push(truncateToWidth(inset + line, width, ""));
          }
        }
        function button(target: Target, label: string, x: number, y = lines.length) {
          const danger = target.op === "kill" || target.op === "confirm";
          const disabled = deciding() && target.op !== "cancel" && target.op !== "confirm" && target.op !== "close";
          const start = inset.length + x;
          if (!disabled) hits.push({ ...target, x: start, end: start + visibleWidth(label), y });
          if (same(focus, target)) return theme.bg(danger ? "toolErrorBg" : "selectedBg", theme.bold(label));
          return theme.fg(disabled ? "dim" : danger ? "error" : target.task ? "accent" : "muted", label);
        }

        // Align usage next to the statuses, independent of the terminal's right edge.
        const elapsedMs = (task: Task) =>
          task.startedAt === undefined ? undefined : (task.finishedAt ?? now) - task.startedAt;
        let statusWidth = 0, longest = 0, mostTokens = 0;
        for (const task of tasks) {
          const icon = states[task.state][1];
          statusWidth = Math.max(statusWidth, visibleWidth(`#${task.taskId}  ${icon} ${task.state}`));
          longest = Math.max(longest, elapsedMs(task) ?? 0);
          mostTokens = Math.max(mostTokens, task.tokens ?? 0);
        }
        let focusedStart: number | undefined;
        const timeWidth = duration(longest).length;
        const tokenWidth = mostTokens.toLocaleString("en-US").length;
        function metadata(task: Task) {
          const [color, icon] = states[task.state];
          const id = muted(`#${task.taskId}`) + "  " + theme.fg(color, `${icon} ${task.state}`);
          const ms = elapsedMs(task);
          const elapsed = ms === undefined ? "" : duration(ms).padStart(timeWidth);
          const tokens = task.tokens === undefined || task.finishedAt === undefined ? "" :
            task.tokens.toLocaleString("en-US").padStart(tokenWidth) + (width < 64 ? " tok" : " tokens");
          const { activity, context } = task;
          const stats: string[] = [];
          if (elapsed) stats.push(activity?.warning
            ? theme.fg("warning", `${elapsed}/${activity.timeoutMinutes}m`) : theme.fg("muted", elapsed));
          if (tokens) stats.push(theme.fg("muted", tokens));
          if (activity) {
            const phase = `${activity.label} ${duration(now - activity.since)}`;
            stats.push(activity.warning ? theme.fg("warning", `⚠ ${phase}`) : theme.fg("accent", phase));
          }
          if (context) {
            const { tokens: used, contextWindow } = context;
            const percent = Math.round(100 * used / contextWindow);
            stats.push(muted(`ctx ${compactTokens(used)}/${compactTokens(contextWindow)} (${percent}%)`));
          }
          const usage = stats.length ? muted(separator) + stats.join(muted(separator)) : "";
          const top = usage ? truncateToWidth(id, statusWidth, "", true) + usage : id;
          const stacked = visibleWidth(top) <= contentWidth || !usage ? top : id + "\n" + stats.join("  ");
          return { id, color, stats, top, stacked };
        }
        // Keep counts and actions aligned even when phases and context lengths differ.
        const live = running.map(metadata);
        const usageWidth = live.reduce((max, row) => Math.max(max, visibleWidth(row.top)),
          statusWidth + timeWidth + 2 * separator.length + 20);
        for (const [i, task] of tasks.entries()) {
          // One extra line is enough to enable scrolling; don't wrap the entire history.
          if (lines.length) lines.push(divider);
          if (lines.length > offset + size && (!focus || focusedStart !== undefined)) break;
          if (focus?.task === task) focusedStart = lines.length;
          const { id, color, stats, top, stacked } = live[i] ?? metadata(task);
          if (task.state === "running") {
            const decision = deciding() && focus?.task === task;
            for (const pieces of liveRows(theme, task, decision, contentWidth, top, stacked, usageWidth)) {
              let line = "";
              for (const p of pieces) {
                line += typeof p === "string" ? p : button({ task, op: p.op }, p.label, visibleWidth(line));
              }
              row(line);
            }
          } else {
            const result = outcome(task);
            const end = [result && theme.fg(color, result), task.toolCalls !== undefined && muted(calls(task))].filter(Boolean).join("  ");
            if (!end || task.state === "queued") row(stacked);
            else if (visibleWidth(top + separator + end) <= contentWidth) row(top + muted(separator) + end);
            else {
              const space = contentWidth - visibleWidth(id + end);
              if (space > 0) row(id + gap(space) + end);
              else { row(id); row(end); }
              if (stats.length) row(stats.join("  "));
            }
          }

          // Emphasize the opening thought without turning a whole paragraph bold.
          const prompt = wrapTextWithAnsi(cleanPrompt(task.name), Math.max(2, contentWidth));
          const first = prompt.findIndex(line => line.trim());
          if (first >= 0) {
            const lead = prompt[first].split(/(?<=[.!?])\s/u, 1)[0];
            prompt[first] = theme.bold(lead) + prompt[first].slice(lead.length);
          }
          for (const line of prompt) lines.push(truncateToWidth(inset + line, width, ""));
        }
        maxOffset = Math.max(0, lines.length - size);
        const selected = hits.find(h => same(focus, h));
        // Reveal the child ID as well as its control whenever both can fit.
        if (selected && focusedStart !== undefined) {
          offset = Math.max(selected.y + 1 - size, Math.min(offset, focusedStart));
        }
        offset = Math.min(offset, maxOffset);
        hits = hits.filter(h => h.y >= offset && h.y < offset + size);
        for (const hit of hits) hit.y += 3 - offset;
        const count = tasks.length + (maxOffset ? "  ↕" : "");
        const title = theme.bold("Children") + theme.fg("accent", `  ${count}`);
        const close = deciding() ? "Esc cancel" : "Esc  close";
        const hint = deciding() ? "← → choose" : running.some(actionable) ? "F2  actions" : "";
        const x = contentWidth - close.length;
        let header = button({ op: "close" }, close, Math.max(0, x), 1);
        if (x > 0) {
          const space = x - hint.length - 3;
          if (hint && space >= visibleWidth(title)) {
            header = (deciding() ? muted(hint) : button({ op: "focus" }, hint, space, 1)) + "   " + header;
          }
          header = truncateToWidth(title, contentWidth - visibleWidth(header), "…", true) + header;
        }
        return [theme.fg("dim", "─".repeat(width)), truncateToWidth(inset + header, width),
          notice ? truncateToWidth(inset + muted(notice), width) : "", ...lines.slice(offset, offset + size)];
      },
    };
  });
  return {
    close() { close?.(); },
    clear() { ui.setWidget(key, undefined); },
  };
}
