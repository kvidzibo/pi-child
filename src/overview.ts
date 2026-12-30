import { isDeepStrictEqual } from "node:util";
import { FooterComponent, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  Container, isKeyRelease, isKeyRepeat, matchesKey, parseKey, stripTerminalSequences, truncateToWidth,
  visibleWidth, wrapTextWithAnsi, type Component, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { Manager } from "./manager.ts";
import { childIcon } from "./bar.ts";
import { validCost, type Price } from "./usage.ts";
import { defaultView, type View } from "./view.ts";
import { ViewEditor } from "./view-editor.ts";

// Zero-width delimiters identify our status even beside identical status text.
export const statusMark = "\u2062";
const key = "pi-child-overview";
const states = {
  running: ["accent", "●"], queued: ["warning", "○"],
  completed: ["success", "✓"], failed: ["error", "×"], cancelled: ["muted", "⊘"],
} as const;

type Task = Manager["tasks"][number];
type Action = { task: Task; op: "wrap" | "kill" | "cancel" | "confirm" };
type Target = Action | { op: "prompt" | "output"; task: Task }
  | { op: "focus" | "close" | "view" | "expand" | "reset"; task?: undefined };
type Hit = Target & { x: number; y: number; end: number };
const same = (a: Target | undefined, b: Target) => a?.op === b.op && a.task === b.task;
const actionable = (task: Task) => task.state === "running" && !task.killed;
const primary = (task: Task): Action => ({ task, op: task.wrapRequested ? "kill" : "wrap" });
const calls = ({ toolCalls = 0 }: Task) => `${toolCalls} tool call${toolCalls === 1 ? "" : "s"}`;
const outcome = (task: Task) => task.state === "completed" && task.wrapRequested ? "Wrapped up" :
  task.state === "failed" && task.killed ? "Killed by you" :
  task.state === "cancelled" ? task.startedAt === undefined ? "Never started" : "Stopped while running" : "";
const separator = "  ·  ";

export function cleanPrompt(text: string) {
  return stripTerminalSequences(text).replace(/\t/g, "    ").replace(/(?![\r\n])\p{Cc}/gu, "");
}

export function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function formatCost(theme: ExtensionUIContext["theme"], { cost, partial }: Price, partialIcon?: () => string) {
  if (!validCost(cost)) return "";
  return theme.fg("muted", "≈") + theme.fg("text", "$" + cost.toFixed(3)) +
    (partial ? " " + (partialIcon?.() ?? theme.fg("warning", "partial")) : "");
}

function compactTokens(tokens: number) {
  return tokens < 1000 ? String(tokens) : Number((tokens / 1000).toFixed(1)) + "k";
}

export function formatSavings(theme: ExtensionUIContext["theme"], tokens: number, long = false, window?: number) {
  const color = tokens < 0 ? "warning" : "success";
  const count = Math.abs(tokens);
  // The short sign shows the change in parent context, so savings are negative.
  if (!long) return theme.fg(color, (tokens > 0 ? "-" : tokens < 0 ? "+" : "") + compactTokens(count));
  const percent = window && window > 0 ? ` (${(100 * count / window).toFixed(1)}%)` : "";
  return theme.fg(color, `≈${compactTokens(count)} parent tokens ${tokens < 0 ? "extra" : "saved"}${percent}`);
}

// Keep buttons as separate pieces until placement so hit boxes follow the
// actual layout, never matching button-like text in a prompt.
type Piece = string | { op: Action["op"]; label: string };
const span = (pieces: Piece[]) => pieces.reduce((n, p) => n + visibleWidth(typeof p === "string" ? p : p.label), 0);
const gap = (n: number) => " ".repeat(Math.max(0, n));

function liveRows(theme: ExtensionUIContext["theme"], task: Task, deciding: boolean, width: number,
  top: string, stacked: string, usageWidth: number, showCalls: boolean): Piece[][] {
  const count = showCalls ? (calls(task) + (task.toolCalls === 1 ? " " : "")).padStart(14) : "";
  // Reserve a context column while usage is unknown; a phase label can use that space.
  const prefix = top + gap(usageWidth - visibleWidth(top)) +
    (top && count ? theme.fg("muted", separator) : "") + count + "    ";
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

  const rows: Piece[][] = stacked ? [[stacked]] : [];
  const space = width - count.length - span(controls);
  if (space > 0) {
    const indent = Math.min(3, space - 1);
    rows.push([gap(indent) + count + gap(space - indent), ...controls]);
  } else {
    if (count) rows.push([count.trim()]);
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

function promptRows(text: string, mode: View["prompt"], expanded: boolean, width: number) {
  const full = cleanPrompt(text);
  const wrap = (value: string) => wrapTextWithAnsi(value, Math.max(2, width));
  if (mode === "lead") {
    const lead = full.trimStart().split(/(?<=[.!?])\s|[\r\n]/u, 1)[0];
    const shortened = lead.length < full.trim().length;
    return { lines: wrap(expanded ? full : lead), shortened };
  }
  // Template literals often include blank lines around the task. Keep those
  // in full prompts, but don't spend either preview row on them.
  const lines = wrap(mode === "twoLines" ? full.trim() : full);
  const shortened = mode === "twoLines" && lines.length > 2;
  if (shortened && expanded) return { lines: wrap(full), shortened };
  if (shortened) {
    lines.length = 2;
    // Reserve space for both the ellipsis and the inline toggle.
    lines[1] = truncateToWidth(lines[1], Math.max(1, width - 11), "").trimEnd().replace(/[,;:]$/, "") + "…";
  }
  return { lines, shortened };
}

export function overview(ui: ExtensionUIContext, manager: Manager, saved: View,
  save: (base: View, next: View, signal: AbortSignal) => Promise<boolean>,
  fitStatus: (width: number, builtin: FooterComponent) => void) {
  let close: (() => void) | undefined;
  let setFooterVisible: ((visible: boolean) => void) | undefined;
  ui.setWidget(key, tui => {
    let open = false;
    // setStatus is text-only. Listen on the footer container, leaving the built-in
    // footer and its own handlers (e.g. pi-context) in place.
    const bottom = tui.children.at(-1);
    if (!(bottom instanceof Container)) return { render: () => [], invalidate() {} };
    let offset = 0, maxOffset = 0;
    let hits: Hit[] = [];
    let editor: ViewEditor | undefined;
    let saving = false;
    const lifetime = new AbortController();
    const expanded = new Set<Task>();
    const outputs = new Set<Task>();
    let revealOutput: Task | undefined;
    let pressed: Target | undefined;
    let focus: Action | undefined;
    let running: Task[] = [], queued: Task[] = [];
    let notice = "";
    let timer: NodeJS.Timeout | undefined;
    const custom = () => !isDeepStrictEqual(saved, defaultView);
    const deciding = () => focus?.op === "cancel" || focus?.op === "confirm";
    function announce(text: string) {
      clearTimeout(timer);
      notice = text;
      if (text) timer = setTimeout(() => { notice = ""; tui.requestRender(); }, 6000).unref();
    }
    let inside = false;
    const restoreMouse: (() => void)[] = [];
    function watchOutsideClicks() {
      let down: TuiMouseEvent | undefined;
      // Fullscreen consumes mouse reports before onTerminalInput. Follow Pi's
      // own hit testing, including other widgets sharing our container.
      function watch(region: Component, scroll = false) {
        const previous = region.handleMouse;
        const handle: Component["handleMouse"] = event => {
          // Pi opens hyperlinks on release instead of sending a click.
          const released = event.type === "release" && down?.screenX === event.screenX && down.screenY === event.screenY;
          down = undefined;
          const check = (event.type === "click" || event.type === "press" || released) && event.button === "left"
            && open && !editor && !saving && available();
          inside = false;
          // Pi skips the default container handler on layout nodes.
          const result = scroll && previous === Container.prototype.handleMouse ? undefined : previous?.call(region, event);
          if (!check || !open || inside) return result;
          // When another component claims the press, Pi sends the click
          // directly to it instead of back through its container.
          if (event.type === "press" && !result) down = event;
          else if (event.type !== "press" || (result && "target" in result)) {
            toggle();
            tui.requestRender();
          }
          return result;
        };
        region.handleMouse = handle;
        restoreMouse.push(() => { if (region.handleMouse === handle) region.handleMouse = previous; });
      }
      for (const region of tui.children) watch(region);
      // Blank space below a short transcript belongs to its scroll view.
      if ("getPrimaryScrollView" in tui && typeof tui.getPrimaryScrollView === "function") {
        const scroll = tui.getPrimaryScrollView();
        if (scroll instanceof Container) watch(scroll, true);
      }
    }
    function stopWatching() {
      for (const restore of restoreMouse.splice(0)) restore();
    }
    function toggle() {
      open = !open;
      if (open) watchOutsideClicks();
      else stopWatching();
      offset = maxOffset = 0;
      focus = pressed = undefined;
      hits = [];
      expanded.clear();
      outputs.clear();
      revealOutput = undefined;
      editor = undefined;
      running = queued = [];
      announce("");
    }
    close = () => { if (open) toggle(); };
    // A Running-only footer can disappear mid-edit. Defer its automatic
    // close until the draft is saved or cancelled, unless it reappears.
    let footerVisible = false;
    setFooterVisible = visible => {
      footerVisible = visible;
      if (!visible && open && !editor && !saving) toggle();
    };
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
    function choose(step = 0) {
      const list = runningTasks(manager.tasks).filter(actionable);
      if (!list.length) return;
      const visible = hits.find(hit => hit.task && list.includes(hit.task));
      const index = focus ? list.indexOf(focus.task) : -1;
      const task = step && index >= 0 ? list[(index + step + list.length) % list.length] : visible?.task ?? list[0];
      focus = primary(task);
      announce("");
    }
    function clearFocus(message = "") {
      focus = pressed = undefined;
      hits = [];
      announce(message);
    }
    function finishEdit(message = "", problem?: "warning" | "error") {
      editor = undefined;
      if (open && footerVisible) clearFocus(message);
      else {
        close?.();
        if (problem) ui.notify(message, problem);
      }
    }
    async function persist(next: View) {
      saving = true;
      try {
        const ok = await save(saved, next, lifetime.signal);
        if (lifetime.signal.aborted) return;
        if (ok) {
          saved = next;
          expanded.clear();
          offset = 0;
          finishEdit("Children view saved.");
        } else finishEdit("Settings changed. Use /reload before editing the view again.", "warning");
      } catch (error) {
        if (!lifetime.signal.aborted) {
          finishEdit("Could not save view: " + cleanPrompt((error as Error).message).replace(/[\r\n]/g, " "), "error");
        }
      } finally {
        saving = false;
        if (!lifetime.signal.aborted) tui.requestRender();
      }
    }
    function edit(result: ReturnType<ViewEditor["input"]>) {
      if (result === "save" && editor) void persist(editor.view);
      if (result === "cancel") finishEdit();
    }
    function activate(target: Target) {
      if (saving || editor) return;
      if (target.op === "view") {
        clearFocus();
        editor = new ViewEditor(saved);
        return;
      }
      if (target.op === "reset") {
        clearFocus();
        void persist(defaultView);
        return;
      }
      if (target.op === "output") {
        clearFocus();
        if (!outputs.delete(target.task)) {
          outputs.add(target.task);
          revealOutput = target.task;
        }
        return;
      }
      if (target.op === "expand" || target.op === "prompt") {
        clearFocus();
        if (target.task) {
          if (!expanded.delete(target.task)) expanded.add(target.task);
        } else {
          if (expanded.size) expanded.clear();
          else for (const task of manager.allTasks) expanded.add(task);
          offset = 0;
        }
        return;
      }
      if (target.op === "close") {
        if (!focus || !deciding()) return toggle();
        target = { task: focus.task, op: "cancel" };
      }
      if (target.op === "focus") {
        if (!deciding()) choose();
        return;
      }
      const { task, op } = target;
      if (!task || !actionable(task) || !manager.tasks.includes(task)) return;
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
            // Leave the press to Pi for drag selection. Don't dismiss on release:
            // Pi will send a click only if the pointer didn't move.
            inside = true;
            if (event.type === "press") return;
            // A rapid second toggle shouldn't start a word selection.
            if ("resetTextSelection" in tui && typeof tui.resetTextSelection === "function") tui.resetTextSelection();
            if (!editor && !saving) toggle();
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
      if (saving || editor) {
        // Mouse reports and terminal replies must still reach Pi's input decoder.
        if (data.startsWith("\x1b") && !parseKey(data) && !data.startsWith("\x1b[200~")) return;
        if (!saving && editor) edit(editor.input(data));
      } else if (matchesKey(data, "escape")) {
        if (!isKeyRepeat(data)) activate({ op: "close" });
      } else if (matchesKey(data, "f3") || matchesKey(data, "f4") || matchesKey(data, "f6")) {
        if (!deciding() && !isKeyRepeat(data)) {
          if (matchesKey(data, "f3")) activate({ op: "view" });
          else if (matchesKey(data, "f4") && saved.prompt !== "full") activate({ op: "expand" });
          else if (matchesKey(data, "f6") && custom()) activate({ op: "reset" });
          else return;
        }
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
        lifetime.abort();
        stopWatching();
        unsubscribe();
        if (dock.handleMouse === click) dock.handleMouse = previous;
      },
      handleMouse(event) {
        inside = true;
        if (!open || !available() || saving) return;
        if (editor) return editor.mouse(event, edit);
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
        if (width > 0 && bottom.children[0] instanceof FooterComponent) fitStatus(width, bottom.children[0]);
        if (!open || width < 1) return [];
        const { theme } = ui;
        const finished = running.find(outcome);
        if (finished) {
          const started = queued.find(t => t.state === "running");
          announce([`#${finished.taskId} ${finished.killed ? "killed" : "wrapped up"}`, calls(finished),
            ...(started ? [`#${started.taskId} started`] : [])].join(separator));
        }
        running = runningTasks(manager.tasks);
        queued = manager.tasks.filter(t => t.state === "queued");
        if (focus && (!running.includes(focus.task) || !actionable(focus.task) || !available())) focus = undefined;
        const result = renderList(theme, width, Math.max(4, Math.floor(tui.terminal.rows / 2)), {
          running, queued, history: manager.allTasks, view: editor?.view ?? saved,
          offset, editor, focus, expanded, outputs, revealOutput, saving, notice,
        });
        revealOutput = undefined;
        if (!editor) ({ hits, offset, maxOffset } = result);
        return result.lines;
      },
    };
  });
  return {
    setView(view = defaultView) { saved = view; },
    setFooterVisible(visible: boolean) { setFooterVisible?.(visible); },
    close() { close?.(); },
    clear() { ui.setWidget(key, undefined); },
  };
}

function runningTasks(tasks: Task[]) {
  return tasks.filter(t => t.state === "running")
    .sort((a, b) => Number(!!b.activity?.warning) - Number(!!a.activity?.warning));
}

export async function editView(ui: ExtensionUIContext, current: View, history: () => Task[], signal: AbortSignal) {
  if (signal.aborted) return;
  return ui.custom<View | undefined>((tui, theme, _keys, done) => {
    const editor = new ViewEditor(current);
    function cancel() { done(undefined); }
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    function edit(result: ReturnType<ViewEditor["input"]>) {
      if (result === "save") return done(editor.view);
      if (result === "cancel") return cancel();
      tui.requestRender();
    }
    return {
      capturesViewportInput: true,
      invalidate() {},
      dispose() { signal.removeEventListener("abort", cancel); },
      handleInput(data) { edit(editor.input(data)); },
      handleMouse(event) {
        const handled = editor.mouse(event, edit);
        if (handled) tui.requestRender();
        return handled;
      },
      render(width) {
        if (width < 1) return [];
        const tasks = history();
        return renderList(theme, width, Math.max(4, Math.floor(tui.terminal.rows / 2)), {
          running: runningTasks(tasks), queued: tasks.filter(t => t.state === "queued"),
          history: tasks, view: editor.view, editor, offset: 0,
        }).lines;
      },
    };
  }, { blocked: { kind: "question", message: "Children list" } });
}

interface ListOptions {
  running: Task[];
  queued: Task[];
  history: Task[];
  view: View;
  editor?: ViewEditor;
  offset: number;
  focus?: Action;
  expanded?: Set<Task>;
  outputs?: Set<Task>;
  revealOutput?: Task;
  saving?: boolean;
  notice?: string;
}

// The inline settings dialog and the footer's F3 editor preview the same branch.
function renderList(theme: ExtensionUIContext["theme"], width: number, height: number, options: ListOptions) {
  const { running, queued, history, view, editor, focus, expanded, saving, notice } = options;
  let offset = editor?.offset ?? options.offset;
  const deciding = focus?.op === "cancel" || focus?.op === "confirm";
  const counts = { completed: 0, failed: 0, cancelled: 0, queued: queued.length };
  const tasks = [...running, ...(view.queued ? queued : [])];
  for (let i = history.length - 1; i >= 0; i--) {
    const task = history[i];
    if (task.state === "queued" || task.state === "running") continue;
    counts[task.state]++;
    if (view[task.state]) tasks.push(task);
  }
  const total = running.length + counts.queued + counts.completed + counts.failed + counts.cancelled;
  const now = performance.now();
  const inset = width >= 4 ? " " : "";
  const available = width - 2 * inset.length;
  const readingWidth = Math.min(140, available);
  // Reserve the preview header and, where possible, three lines of data.
  const panelHeight = editor?.height(Math.max(1, height - 5)) ?? 0;
  const size = height - (editor ? 2 : 3) - panelHeight;
  const muted = (text: string) => theme.fg("muted", text);
  const lines: (string | undefined)[] = []; // Size dividers once the visible rows are known.
  let hits: Hit[] = [];
  function row(text: string) {
    for (const line of wrapTextWithAnsi(text, Math.max(2, available))) {
      lines.push(truncateToWidth(inset + line, width, ""));
    }
  }
  function button(target: Target, label: string, x: number, y = lines.length) {
    const danger = target.op === "kill" || target.op === "confirm";
    const disabled = !!editor || saving ||
      deciding && target.op !== "cancel" && target.op !== "confirm" && target.op !== "close";
    const start = inset.length + x;
    if (!disabled) hits.push({ ...target, x: start, end: start + visibleWidth(label), y });
    if (same(focus, target)) return theme.bg(danger ? "toolErrorBg" : "selectedBg", theme.bold(label));
    return theme.fg(disabled ? "dim" : danger ? "error" :
      target.task || target.op === "view" || target.op === "reset" ? "accent" : "muted", label);
  }

  // Keep a compact inline layout when profiles are hidden or absent on older branches.
  const profiles = (view.model || view.thinking) && tasks.some(task => task.profile);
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
    if (elapsed && (view.elapsed || activity?.warning)) stats.push(activity?.warning
      ? theme.fg("warning", `${elapsed}/${activity.timeoutMinutes}m`) : theme.fg("muted", elapsed));
    if (view.tokens && tokens) stats.push(theme.fg("muted", tokens));
    const cost = view.cost && formatCost(theme, task);
    if (cost) stats.push(cost);
    if (activity && (view.activity || activity.warning)) {
      const phase = `${activity.label} ${duration(now - activity.since)}`;
      stats.push(activity.warning ? theme.fg("warning", `⚠ ${phase}`) : theme.fg("accent", phase));
    }
    if (view.context && context) {
      const { tokens: used, contextWindow } = context;
      const percent = Math.round(100 * used / contextWindow);
      stats.push(muted(`ctx ${compactTokens(used)}/${compactTokens(contextWindow)} (${percent}%)`));
    }
    if (view.saved && task.estimatedContextSaved !== undefined) {
      stats.push(formatSavings(theme, task.estimatedContextSaved));
    }
    if (profiles) {
      const { profile } = task;
      // Configured IDs are provider/model. Keep slashes within the model ID.
      let detail = childIcon;
      if (profile && view.model) detail += " " + muted(profile.model.slice(profile.model.indexOf("/") + 1));
      if (profile && view.thinking) detail += muted(separator) + theme.fg("accent", profile.thinking);
      const heading = truncateToWidth(id, statusWidth, "", true) + muted(separator) + detail;
      const top = stats.length ? "    " + stats.join(muted(separator)) : "";
      return { id: visibleWidth(heading) <= available ? heading : id + "\n" + detail, color, stats, top, stacked: top };
    }
    const usage = stats.length ? muted(separator) + stats.join(muted(separator)) : "";
    const top = usage ? truncateToWidth(id, statusWidth, "", true) + usage : id;
    const stacked = visibleWidth(top) <= available || !usage ? top : id + "\n" + stats.join("  ");
    return { id, color, stats, top, stacked };
  }
  // Keep counts and actions aligned even when phases and context lengths differ.
  const live = running.map(metadata);
  const usageWidth = live.reduce((max, row) => Math.max(max, visibleWidth(row.top)),
    !profiles && view.context ? statusWidth + (view.elapsed ? timeWidth + separator.length : 0) + separator.length + 20 : 0);
  let moreRows = false;
  for (const [i, task] of tasks.entries()) {
    // The editor pages through the preview, so look one page ahead. In the
    // list, one extra row is enough. Never wrap the entire history just to count it.
    if (lines.length) lines.push(undefined);
    if (lines.length > offset + (editor ? size * 2 : size) && (!focus || focusedStart !== undefined)) {
      moreRows = true;
      break;
    }
    if (focus?.task === task) focusedStart = lines.length;
    const { id, color, stats, top, stacked } = live[i] ?? metadata(task);
    if (profiles) row(id);
    if (task.state === "running") {
      const decision = deciding && focus?.task === task;
      for (const pieces of liveRows(theme, task, decision, available, top, stacked, usageWidth, view.toolCalls)) {
        let line = "";
        for (const p of pieces) {
          line += typeof p === "string" ? p : button({ task, op: p.op }, p.label, visibleWidth(line));
        }
        row(line);
      }
    } else {
      const result = outcome(task);
      const end = [result && theme.fg(color, result), view.toolCalls && task.toolCalls !== undefined && muted(calls(task))].filter(Boolean).join("  ");
      if (profiles) {
        if (top || end) row([top, end].filter(Boolean).join(muted(separator)));
      } else if (!end || task.state === "queued") row(stacked);
      else if (visibleWidth(top + separator + end) <= available) row(top + muted(separator) + end);
      else {
        const space = available - visibleWidth(id + end);
        if (space > 0) row(id + gap(space) + end);
        else { row(id); row(end); }
        if (stats.length) row(stats.join("  "));
      }
    }

    // Emphasize the opening thought without turning a whole paragraph bold.
    const isExpanded = !editor && expanded?.has(task) === true;
    const { lines: prompt, shortened } = promptRows(task.name, view.prompt, isExpanded, readingWidth);
    const first = prompt.findIndex(line => line.trim());
    if (first >= 0) {
      const lead = prompt[first].split(/(?<=[.!?])\s/u, 1)[0];
      prompt[first] = theme.bold(lead) + prompt[first].slice(lead.length);
    }
    function appendControl(op: "prompt" | "output", text: string) {
      const label = truncateToWidth(text, readingWidth, "");
      const end = visibleWidth(prompt.at(-1)!) + 2;
      if (end + visibleWidth(label) <= readingWidth) {
        prompt[prompt.length - 1] += "  " + button({ op, task }, label, end, lines.length + prompt.length - 1);
      } else prompt.push(button({ op, task }, label, 0, lines.length + prompt.length));
    }
    if (shortened) appendControl("prompt", isExpanded ? "[ less ]" : "[ more ]");
    const showOutput = !editor && options.outputs?.has(task);
    if (task.output) appendControl("output", showOutput ? "[ hide output ]" : "[ show output ]");
    for (const line of prompt) lines.push(truncateToWidth(inset + line, width, ""));
    if (showOutput && task.output) {
      const mark = readingWidth >= 4 ? theme.fg(task.state === "failed" ? "error" : "accent", "│ ") : "";
      const output = wrapTextWithAnsi(cleanPrompt(task.output), Math.max(2, readingWidth - visibleWidth(mark)));
      // Reveal the first lines on expansion, then leave scrolling to the user.
      if (options.revealOutput === task) {
        offset = Math.max(offset, lines.length + Math.min(output.length, 3, Math.max(1, size - 1)) - size);
      }
      for (const line of output) lines.push(truncateToWidth(inset + mark + line, width, ""));
    }
  }
  if (!tasks.length) row(muted(!total ? "No children yet." :
    "No matching children. " + (editor ? "R to restore defaults." : "F3 to change the view.")));
  const maxOffset = Math.max(0, lines.length - size);
  const selected = hits.find(h => same(focus, h));
  // Reveal the child ID as well as its control whenever both can fit.
  if (selected && focusedStart !== undefined) {
    offset = Math.max(selected.y + 1 - size, Math.min(offset, focusedStart));
  }
  offset = Math.min(offset, maxOffset);
  hits = hits.filter(h => h.y >= offset && h.y < offset + size);
  for (const hit of hits) hit.y += 3 - offset;
  const count = (tasks.length === total ? tasks.length : tasks.length + "/" + total) + (maxOffset ? "  ↕" : "");
  const title = theme.bold(editor ? "Preview" : "Children") + theme.fg("accent", `  ${count}`);
  const page = lines.slice(offset, offset + size);
  // Keep prose at reading width, but let headings and controls extend the list.
  let contentWidth = readingWidth;
  if (available > readingWidth) {
    for (const line of page) {
      if (line) contentWidth = Math.max(contentWidth, visibleWidth(line) - inset.length);
    }
  }
  const divider = inset + theme.fg("dim", "─".repeat(contentWidth));
  const body = page.map(line => line ?? divider);
  const top = theme.fg("dim", "─".repeat(width));
  if (editor) {
    const panel = editor.render(theme, contentWidth, panelHeight, counts, {
      x: inset.length, y: 2 + body.length, pageSize: size, maxOffset, offset,
    });
    const rows = saving ? "Saving…" : maxOffset ?
      `Rows ${offset + 1}–${offset + size}` + (moreRows ? "" : ` of ${lines.length}`) : "";
    const header = title + gap(contentWidth - visibleWidth(title) - rows.length) + muted(rows);
    return { lines: [top, truncateToWidth(inset + header, width), ...body, ...panel.map(line => inset + line)], hits, offset, maxOffset };
  }
  const close = deciding ? "Esc cancel" : "Esc  close";
  let x = Math.max(0, contentWidth - close.length);
  let header = button({ op: "close" }, close, x, 1);
  function prepend(label: string, target?: Target) {
    const start = x - label.length - 3;
    if (start < visibleWidth(title)) return;
    x = start;
    header = (target ? button(target, label, x, 1) : muted(label)) + "   " + header;
  }
  if (deciding) prepend("← → choose");
  else {
    if (running.some(actionable)) prepend("F2  actions", { op: "focus" });
    prepend("F3  view", { op: "view" });
    if (view.prompt !== "full") prepend(expanded?.size ? "F4  collapse" : "F4  expand", { op: "expand" });
  }
  header = truncateToWidth(title, x, "…", true) + header;
  let info = saving ? "Saving…" : notice;
  if (!info && !focus && !isDeepStrictEqual(view, defaultView)) {
    const reset = "F6  defaults";
    const start = contentWidth - reset.length;
    info = "Custom view";
    if (start > info.length) info += gap(start - info.length) + button({ op: "reset" }, reset, start, 2);
  }
  return { lines: [top, truncateToWidth(inset + header, width), info ? truncateToWidth(inset + muted(info), width) : "", ...body], hits, offset, maxOffset };
}
