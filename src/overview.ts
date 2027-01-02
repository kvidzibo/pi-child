import { FooterComponent, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  Container, isKeyRelease, isKeyRepeat, matchesKey, parseKey, truncateToWidth, visibleWidth,
  wrapTextWithAnsi, type Component, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { Manager } from "./manager.ts";
import { childIcon } from "./bar.ts";
import {
  calls, cleanPrompt, compactTokens, duration, failure, formatCost, formatSavings, leads, modelName, separator, states, type Task,
} from "./format.ts";
import { showReport } from "./report-page.ts";
import { defaultView, type View } from "./view.ts";
import { ViewEditor } from "./view-editor.ts";

// Zero-width delimiters identify our status even beside identical status text.
export const statusMark = "\u2062";
const key = "pi-child-overview";
const unsent = " Your message was not sent.";
export type Action = { task: Task; op: "wrap" | "kill" | "cancel" | "confirm" };
export type Target = Action | { op: "prompt"; task: Task } | { op: "output"; task: Task }
  | { op: "focus" | "close" | "view" | "expand"; task?: undefined };
type Hit = Target & { x: number; y: number; end: number };
const same = (a: Target | undefined, b: Target) => a?.op === b.op && a.task === b.task;
export const actionable = (task: Task) => task.state === "running" && !task.killed;
export const deciding = (action: Target | undefined) => action?.op === "cancel" || action?.op === "confirm";
const primary = (task: Task): Action => ({ task, op: task.wrapRequested ? "kill" : "wrap" });
const outcome = (task: Task) => task.killed && task.state !== "running" ? "Killed by you" :
  task.state === "completed" && task.wrapRequested ? "Wrapped up" :
  task.state === "cancelled" ? task.startedAt === undefined ? "Never started" : "Stopped while running" : "";

// Say how a child ended that did not simply finish or fail by itself.
export function ending(running: Task[], queued: Task[]) {
  const task = running.find(outcome);
  if (!task) return "";
  const how = task.killed ? "killed" : task.state === "completed" ? "wrapped up" :
    task.stopped ? "stopped by the agent" : "cancelled";
  const next = queued.find(t => t.state === "running");
  return [`#${task.taskId} ${how}`, calls(task), ...(next ? [`#${next.taskId} started`] : [])].join(separator);
}

// One step towards a wrap-up or a kill, for the list and its dialog.
export function perform(manager: Manager, { task, op }: Action): { focus?: Action; notice: string } | undefined {
  if (!actionable(task) || !manager.tasks.includes(task)) return;
  if (op === "wrap") {
    if (!manager.requestWrapUp(task.taskId)) return;
    return { focus: primary(task), notice: `Asked #${task.taskId} to wrap up. Still running.` };
  }
  if (!task.wrapRequested) return;
  if (op === "kill") return { focus: { task, op: "cancel" }, notice: "" };
  if (op === "cancel") return { focus: primary(task), notice: `Kill canceled. #${task.taskId} is still running.` };
  if (manager.kill(task.taskId)) return { notice: "" };
}

export class Buttons {
  hits: Hit[] = [];
  pressed?: Target;

  clear() {
    this.hits = [];
    this.pressed = undefined;
  }

  mouse(event: TuiMouseEvent, activate: (target: Target) => void) {
    if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return;
    const hit = this.hits.find(h => h.y === event.y && event.x >= h.x && event.x < h.end);
    // Pi may redraw between press and click (including moving a different
    // child under the pointer). Require the same task object AND operation.
    if (event.type === "press") this.pressed = hit;
    else {
      const match = hit && same(this.pressed, hit) && (event.clickCount ?? 1) === 1;
      this.pressed = undefined;
      if (match) activate(hit);
    }
    if (hit) return { handled: true };
  }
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

function promptRows(task: Task, mode: View["prompt"], expanded: boolean, width: number, lead: (task: Task) => string) {
  const full = cleanPrompt(task.name);
  const wrap = (value: string) => wrapTextWithAnsi(value, Math.max(2, width));
  if (mode === "lead") {
    const opening = lead(task);
    return { lines: wrap(expanded ? full.trim() : opening), shortened: opening !== full.trim() };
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
    let anchor: Anchor | undefined;
    const buttons = new Buttons();
    let saving = false;
    // A report or the view editor has the place of the prompt.
    let busy = false;
    const lifetime = new AbortController();
    const expanded = new Set<Task>();
    let focus: Action | undefined;
    // The child that had the focus ended by itself. An Enter meant for it must
    // not send a half-written message.
    let lost: Task | undefined;
    let running: Task[] = [], queued: Task[] = [];
    let notice = "";
    let timer: NodeJS.Timeout | undefined;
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
          if (event.type === "press") lost = undefined;
          // Pi opens hyperlinks on release instead of sending a click.
          const released = event.type === "release" && down?.screenX === event.screenX && down.screenY === event.screenY;
          down = undefined;
          const check = (event.type === "click" || event.type === "press" || released) && event.button === "left"
            && open && !busy && !saving && available();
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
      anchor = undefined;
      focus = lost = undefined;
      buttons.clear();
      expanded.clear();
      running = queued = [];
      announce("");
    }
    close = () => { if (open) toggle(); };
    // A Running-only footer can disappear while the user reads a report or
    // edits the view. Defer its automatic close, unless it reappears.
    let footerVisible = false;
    setFooterVisible = visible => {
      footerVisible = visible;
      if (visible || !open) return;
      sync();
      if (!busy && !saving && !lost) toggle();
    };
    // Pi replaces the prompt for inline dialogs. Never take input away from a
    // dialog, overlay, or the editor's autocomplete menu.
    function available() {
      if (tui.hasOverlay()) return;
      const slot = tui.children.at(-3);
      const prompt = slot instanceof Container && slot.children[0];
      if (!prompt || !("getText" in prompt) || !("onSubmit" in prompt) || typeof prompt.onSubmit !== "function") return;
      if ("focused" in prompt && prompt.focused === false) return;
      if ("isShowingAutocomplete" in prompt && typeof prompt.isShowingAutocomplete === "function"
        && prompt.isShowingAutocomplete()) return;
      return prompt;
    }
    function choose(step = 0) {
      const list = active(manager.tasks).running.filter(actionable);
      if (!list.length) return;
      const visible = buttons.hits.find(hit => hit.task && list.includes(hit.task));
      const index = focus ? list.indexOf(focus.task) : -1;
      const task = step && index >= 0 ? list[(index + step + list.length) % list.length] : visible?.task ?? list[0];
      focus = primary(task);
      announce("");
    }
    function clearFocus(message = "") {
      focus = undefined;
      buttons.clear();
      announce(message);
    }
    // Follow the children since the last redraw or key.
    function sync() {
      const message = ending(running, queued);
      if (message) announce(message);
      ({ running, queued } = active(manager.tasks));
      if (!focus || (actionable(focus.task) && running.includes(focus.task) && available())) return;
      if (!running.includes(focus.task) && available()) {
        lost = focus.task;
        if (!message) announce(`#${lost.taskId} ${lost.state}.`);
      }
      focus = undefined;
    }
    // Report in the list, or as a notification once it has closed with the footer.
    function finish(message: string, level?: "info" | "warning" | "error") {
      if (open && footerVisible) return clearFocus(message);
      close?.();
      if (level) ui.notify(message, level);
    }
    // Keep the list, and its hold on Enter, until the result is dealt with.
    async function dialog<T>(show: Promise<T>, finished?: (value: T) => Promise<void>) {
      clearFocus();
      busy = true;
      try {
        const value = await show;
        busy = false;
        await finished?.(value);
      } finally {
        busy = false;
        if (!footerVisible) close?.();
        if (!lifetime.signal.aborted) tui.requestRender();
      }
    }
    async function persist(next: View | undefined) {
      if (!next || lifetime.signal.aborted) return;
      saving = true;
      try {
        const ok = await save(saved, next, lifetime.signal);
        if (lifetime.signal.aborted) return;
        if (ok) {
          saved = next;
          expanded.clear();
          offset = 0;
          anchor = undefined;
          finish("Children view saved.");
        } else finish("Settings changed. Use /reload before editing the view again.", "warning");
      } catch (error) {
        if (!lifetime.signal.aborted) {
          finish("Could not save view: " + cleanPrompt((error as Error).message).replace(/[\r\n]/g, " "), "error");
        }
      } finally {
        saving = false;
        if (!lifetime.signal.aborted) tui.requestRender();
      }
    }
    function activate(target: Target) {
      if (saving || busy) return;
      if (target.op === "view") {
        void dialog(editView(ui, saved, () => manager.allTasks, lifetime.signal), persist);
        return;
      }
      if (target.op === "output") {
        void dialog(showReport(ui, () => listed({ ...active(manager.tasks), history: manager.allTasks, view: saved }),
          target.task, lifetime.signal));
        return;
      }
      if (target.op === "expand" || target.op === "prompt") {
        clearFocus();
        // The rows above stay as they are, so the row number keeps the place.
        anchor = undefined;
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
        if (!focus || !deciding(focus)) return toggle();
        target = { task: focus.task, op: "cancel" };
      }
      if (!target.task) {
        if (!deciding(focus)) choose();
        return;
      }
      if (deciding(focus) && (!deciding(target) || target.task !== focus?.task)) return;
      const step = perform(manager, target);
      if (!step) return;
      focus = step.focus;
      announce(step.notice);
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
            if (!busy && !saving) toggle();
            return { handled: true };
          }
        }
      }
      return previous?.call(bottom, event);
    };
    dock.handleMouse = click;
    const unsubscribe = ui.onTerminalInput(data => {
      if (!open || busy || isKeyRelease(data)) return;
      const prompt = available();
      if (!prompt) {
        focus = lost = buttons.pressed = undefined;
        return;
      }
      // Mouse reports and terminal replies are not keys.
      if (data.startsWith("\x1b") && !parseKey(data) && !data.startsWith("\x1b[200~")) return;
      sync();
      if (lost) {
        const enter = matchesKey(data, "enter");
        if (enter && isKeyRepeat(data)) return { consume: true };
        const { taskId } = lost;
        lost = undefined;
        if (enter) {
          const draft = typeof prompt.getText === "function" && prompt.getText().trim();
          finish(`#${taskId} had already ended.${draft ? unsent : ""}`, "info");
          tui.requestRender();
          return { consume: true };
        }
        if (!footerVisible && !matchesKey(data, "escape")) {
          close?.();
          tui.requestRender();
          return;
        }
      }
      // A second Enter after saving the view must not send the prompt either.
      if (saving && matchesKey(data, "enter")) return { consume: true };
      if (notice.endsWith(unsent)) announce(""); // This key may send it.
      if (matchesKey(data, "escape")) {
        if (!isKeyRepeat(data)) activate({ op: "close" });
      } else if (matchesKey(data, "f3") || matchesKey(data, "f4")) {
        if (!deciding(focus) && !isKeyRepeat(data)) {
          if (matchesKey(data, "f3")) activate({ op: "view" });
          else if (saved.prompt !== "full") activate({ op: "expand" });
          else return;
        }
      } else if (matchesKey(data, "f2")) {
        if (!deciding(focus)) choose();
      } else if (!focus) return;
      else if (matchesKey(data, "enter")) {
        if (!isKeyRepeat(data)) activate(focus);
      } else if (matchesKey(data, "up") || matchesKey(data, "down")) {
        if (!deciding(focus)) choose(matchesKey(data, "up") ? -1 : 1);
      } else if (deciding(focus) && (matchesKey(data, "left") || matchesKey(data, "right"))) {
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
        if (!open || busy || !available() || saving) return;
        if (event.type === "wheel" && event.wheelDelta && maxOffset) {
          if (!deciding(focus)) {
            focus = undefined;
            offset = Math.max(0, Math.min(maxOffset, offset + event.wheelDelta));
            anchor = undefined;
          }
          return { handled: true };
        }
        return buttons.mouse(event, activate);
      },
      render(width) {
        if (width > 0 && bottom.children[0] instanceof FooterComponent) fitStatus(width, bottom.children[0]);
        if (!open || busy || width < 1) return [];
        sync();
        const result = renderList(ui.theme, width, listHeight(tui), {
          running, queued, history: manager.allTasks, view: saved, offset, anchor: focus ? undefined : anchor,
          focus, expanded, saving, notice,
        });
        ({ hits: buttons.hits, offset, maxOffset, anchor } = result);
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

export const listHeight = (tui: TUI) => Math.max(4, Math.floor(tui.terminal.rows / 2));

// Children that need attention come first.
export function active(tasks: Task[]) {
  return {
    running: tasks.filter(t => t.state === "running")
      .sort((a, b) => Number(!!b.activity?.warning) - Number(!!a.activity?.warning)),
    queued: tasks.filter(t => t.state === "queued"),
  };
}

export function listed({ running, queued, history, view }: Pick<ListOptions, "running" | "queued" | "history" | "view">) {
  const finished = history.filter(t => t.state !== "running" && t.state !== "queued" && view[t.state]);
  return [...running, ...(view.queued ? queued : []), ...finished.reverse()];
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
        const { lines } = renderList(theme, width, listHeight(tui), {
          ...active(tasks), history: tasks, view: editor.view, editor, offset: 0,
        });
        return [...lines, theme.fg("dim", "─".repeat(width))];
      },
    };
  }, { blocked: { kind: "question", message: "Children list" } });
}

// The child to hold on to while others start and finish. `line` is the distance
// from its first row to the top of the view. A `state` releases it once that changes.
export type Anchor = { task: Task; line: number; state?: Task["state"] };

interface ListOptions {
  running: Task[];
  queued: Task[];
  history: Task[];
  view: View;
  editor?: ViewEditor;
  offset: number;
  anchor?: Anchor;
  focus?: Action;
  expanded?: Set<Task>;
  saving?: boolean;
  notice?: string;
  // The dialog has a selected child, and keys instead of the F2-F4 controls.
  keyboard?: boolean;
  cursor?: Task;
  reveal?: boolean;
}

// The list above the prompt, its dialog and the view editor draw the same branch.
export function renderList(theme: ExtensionUIContext["theme"], width: number, height: number, options: ListOptions) {
  const { running, queued, history, view, editor, focus, expanded, saving, notice, keyboard, cursor } = options;
  let offset = editor?.offset ?? options.offset;
  const asking = deciding(focus);
  const tasks = listed(options);
  const counts = { completed: 0, failed: 0, cancelled: 0, queued: queued.length };
  for (const { state } of history) if (state !== "queued" && state !== "running") counts[state]++;
  const total = running.length + counts.queued + counts.completed + counts.failed + counts.cancelled;
  const now = performance.now();
  const inset = width >= 4 ? " " : "";
  const available = width - 2 * inset.length;
  const readingWidth = Math.min(140, available);
  const pointer = keyboard && available >= 12 ? 2 : 0;
  const rowWidth = available - pointer;
  // Reserve the preview header and, where possible, three lines of data.
  const panelHeight = editor?.height(Math.max(1, height - 5)) ?? 0;
  const size = height - (editor ? 2 : 3) - panelHeight;
  const muted = (text: string) => theme.fg("muted", text);
  const lines: (string | undefined)[] = []; // Size dividers once the visible rows are known.
  let hits: Hit[] = [];
  function row(text: string) {
    for (const line of wrapTextWithAnsi(text, Math.max(2, rowWidth))) {
      lines.push(truncateToWidth(inset + line, width, ""));
    }
  }
  function button(target: Target, label: string, x: number, y = lines.length) {
    const danger = target.op === "kill" || target.op === "confirm";
    const disabled = !!editor || saving ||
      asking && !deciding(target) && target.op !== "close";
    const start = inset.length + x;
    if (!disabled) hits.push({ ...target, x: start, end: start + visibleWidth(label), y });
    const enter = keyboard && !asking && target.task === cursor && target.op === (cursor?.output ? "output" : "prompt");
    if (enter || same(focus, target)) return theme.bg(danger ? "toolErrorBg" : "selectedBg", theme.bold(label));
    return theme.fg(disabled ? "dim" : danger ? "error" :
      target.task || target.op === "view" ? "accent" : "muted", label);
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
      let detail = childIcon;
      if (profile && view.model) detail += " " + muted(modelName(profile.model));
      if (profile && view.thinking) detail += muted(separator) + theme.fg("accent", profile.thinking);
      const heading = truncateToWidth(id, statusWidth, "", true) + muted(separator) + detail;
      const top = stats.length ? "    " + stats.join(muted(separator)) : "";
      return { id: visibleWidth(heading) <= rowWidth ? heading : id + "\n" + detail, color, stats, top, stacked: top };
    }
    const usage = stats.length ? muted(separator) + stats.join(muted(separator)) : "";
    const top = usage ? truncateToWidth(id, statusWidth, "", true) + usage : id;
    const stacked = visibleWidth(top) <= rowWidth || !usage ? top : id + "\n" + stats.join("  ");
    return { id, color, stats, top, stacked };
  }
  // Keep counts and actions aligned even when phases and context lengths differ.
  const live = running.map(metadata);
  const usageWidth = live.reduce((max, row) => Math.max(max, visibleWidth(row.top)),
    !profiles && view.context ? statusWidth + (view.elapsed ? timeWidth + separator.length : 0) + separator.length + 20 : 0);
  const lead = leads(tasks);
  const held = options.anchor;
  const anchor = held && tasks.includes(held.task) && (!held.state || held.state === held.task.state) ? held : undefined;
  const reveal = options.reveal ? cursor : undefined;
  const needed = new Set([anchor?.task, focus?.task, reveal].filter(task => task && tasks.includes(task)));
  const blocks: { task: Task; start: number; end: number }[] = [];
  let moreRows = false;
  for (const [i, task] of tasks.entries()) {
    // The editor pages through the preview, so look one page ahead. In the
    // list, one extra row is enough. Never wrap the entire history just to count it.
    if (lines.length) lines.push(undefined);
    if (lines.length > offset + (editor ? size * 2 : size) && !needed.size) {
      moreRows = true;
      break;
    }
    const start = lines.length;
    const { id, color, stats, top, stacked } = live[i] ?? metadata(task);
    if (profiles) row(id);
    if (task.state === "running") {
      const decision = asking && focus?.task === task;
      for (const pieces of liveRows(theme, task, decision, rowWidth, top, stacked, usageWidth, view.toolCalls)) {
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
      else if (visibleWidth(top + separator + end) <= rowWidth) row(top + muted(separator) + end);
      else {
        const space = rowWidth - visibleWidth(id + end);
        if (space > 0) row(id + gap(space) + end);
        else { row(id); row(end); }
        if (stats.length) row(stats.join("  "));
      }
    }

    if (pointer) {
      const heading = lines[start]!.slice(inset.length);
      const selected = theme.bold("→ " + heading);
      lines[start] = inset + (task !== cursor ? "  " + heading :
        theme.bg("selectedBg", truncateToWidth(selected, Math.max(readingWidth, visibleWidth(selected)), "", true)));
      for (const hit of hits) {
        if (hit.y !== start) continue;
        hit.x += pointer;
        hit.end += pointer;
      }
    }
    const error = task.state === "failed" && !task.killed && failure(task.output ?? "");
    if (error) {
      const indent = readingWidth >= 24 ? 4 : 0;
      lines.push(inset + gap(indent) + theme.fg("error", truncateToWidth(error, readingWidth - indent, "…")));
    }

    // Emphasize the opening thought without turning a whole paragraph bold.
    const isExpanded = !editor && expanded?.has(task) === true;
    const { lines: prompt, shortened } = promptRows(task, view.prompt, isExpanded, readingWidth, lead);
    const first = prompt.findIndex(line => line.trim());
    if (first >= 0) {
      const opening = prompt[first].split(/(?<=[.!?])\s/u, 1)[0];
      prompt[first] = theme.bold(opening) + prompt[first].slice(opening.length);
    }
    function appendControl(op: "prompt" | "output", text: string) {
      const label = truncateToWidth(text, readingWidth, "");
      const end = visibleWidth(prompt.at(-1)!) + 2;
      if (end + visibleWidth(label) <= readingWidth) {
        prompt[prompt.length - 1] += "  " + button({ op, task }, label, end, lines.length + prompt.length - 1);
      } else prompt.push(button({ op, task }, label, 0, lines.length + prompt.length));
    }
    if (shortened) appendControl("prompt", isExpanded ? "[ less ]" : "[ more ]");
    if (task.output) appendControl("output", "[ read report ]");
    for (const line of prompt) lines.push(truncateToWidth(inset + line, width, ""));
    blocks.push({ task, start, end: lines.length });
    // A prompt can have become shorter in the meantime.
    if (anchor?.task === task) offset = Math.max(0, start + Math.min(anchor.line, lines.length - start - 1));
    needed.delete(task);
  }
  if (!tasks.length) row(muted(!total ? "No children yet." :
    "No matching children. " + (editor ? "R to restore defaults." :
      keyboard ? "Change the view in /pi-child → Children list." : "F3 to change the view.")));
  const maxOffset = Math.max(0, lines.length - size);
  const revealed = blocks.find(b => b.task === reveal);
  if (revealed) offset = Math.min(revealed.start, Math.max(offset, revealed.end - size));
  const selected = hits.find(h => same(focus, h));
  // Reveal the child ID as well as its control whenever both can fit.
  const focused = selected && blocks.find(b => b.task === focus?.task);
  if (selected && focused) offset = Math.max(selected.y + 1 - size, Math.min(offset, focused.start));
  offset = Math.min(offset, maxOffset);
  const visible = blocks.map(b => ({ ...b, rows: Math.min(b.end, offset + size) - Math.max(b.start, offset) }))
    .filter(b => b.rows > 0);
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
    const rows = maxOffset ?
      `Rows ${offset + 1}–${offset + size}` + (moreRows ? "" : ` of ${lines.length}`) : "";
    const header = title + gap(contentWidth - visibleWidth(title) - rows.length) + muted(rows);
    return { lines: [top, truncateToWidth(inset + header, width), ...body, ...panel.map(line => inset + line)],
      hits, offset, maxOffset, size, visible: [] };
  }
  const close = asking ? "Esc cancel" : keyboard ? "Esc close" : "Esc  close";
  let x = Math.max(0, contentWidth - close.length);
  let header = button({ op: "close" }, close, x, 1);
  const left: string[] = []; // Keys without room in the header
  function prepend(label: string, target?: Target) {
    const start = x - label.length - 3;
    if (start < visibleWidth(title)) {
      left.unshift(label);
      return;
    }
    x = start;
    header = (target ? button(target, label, x, 1) : muted(label)) + "   " + header;
  }
  if (asking) prepend("← → choose");
  else if (keyboard) {
    if (cursor && actionable(cursor)) prepend(cursor.wrapRequested ? "K kill" : "W wrap up");
    if (maxOffset) prepend("PgUp/PgDn scroll");
    if (cursor) prepend(cursor.output ? "Enter report" : "Enter prompt");
    if (tasks.length > 1) prepend("↑↓ child");
  } else {
    if (running.some(actionable)) prepend("F2  actions", { op: "focus" });
    prepend("F3  view", { op: "view" });
    if (view.prompt !== "full") prepend(expanded?.size ? "F4  collapse" : "F4  expand", { op: "expand" });
  }
  header = truncateToWidth(title, x, "…", true) + header;
  const info = saving ? "Saving…" : notice || (keyboard ? left.join("   ") : "");
  return {
    lines: [top, truncateToWidth(inset + header, width), info ? truncateToWidth(inset + muted(info), width) : "", ...body],
    hits, offset, maxOffset: moreRows ? Infinity : maxOffset, size, anchor: hold(), visible,
  };

  // Hold on to the selected child, else to an expanded prompt in view, else to
  // the first finished child, whose place is stable. At the top, stay at the top.
  function hold(): Anchor | undefined {
    const place = (b: typeof visible[number] | undefined, state?: Task["state"]) =>
      b && { task: b.task, line: offset - b.start, ...(state && { state }) };
    const chosen = visible.find(b => b.task === cursor) ??
      visible.filter(b => expanded?.has(b.task)).sort((a, b) => b.rows - a.rows)[0];
    if (chosen || !offset) return place(chosen);
    const finished = visible.find(({ task }) => task.state !== "running" && task.state !== "queued");
    return place(finished) ?? place(visible[0], visible[0]?.task.state);
  }
}
