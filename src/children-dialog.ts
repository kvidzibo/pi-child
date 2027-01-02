import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";
import type { Task } from "./format.ts";
import type { Manager } from "./manager.ts";
import {
  actionable, active, Buttons, deciding, ending, listed, listHeight, perform, renderList, type Action, type Anchor, type Target,
} from "./overview.ts";
import { showReport } from "./report-page.ts";
import type { View } from "./view.ts";

interface Place {
  cursor?: Task;
  // Where the selected child was, in case it leaves the list.
  index: number;
  offset: number;
  anchor?: Anchor;
  reveal: boolean;
  expanded: Set<Task>;
}

// The same list as above the prompt, as a dialog. It needs no mouse, so it also works in regular mode.
export async function showChildren(ui: ExtensionUIContext, manager: Manager, view: View, signal: AbortSignal) {
  const place: Place = { index: 0, offset: 0, reveal: false, expanded: new Set() };
  while (!signal.aborted) {
    const task = await pickChild(ui, manager, view, signal, place);
    if (!task) return;
    const last = await showReport(ui, () => listed({ ...active(manager.tasks), history: manager.allTasks, view }), task, signal);
    if (last === task) continue;
    place.cursor = last;
    place.reveal = true;
  }
}

function pickChild(ui: ExtensionUIContext, manager: Manager, view: View, signal: AbortSignal, place: Place) {
  return ui.custom<Task | undefined>((tui, theme, _keys, done) => {
    const buttons = new Buttons();
    let focus: Action | undefined; // Only while confirming a kill
    let maxOffset = 0, size = 1;
    let { running, queued } = active(manager.tasks);
    let notice = "";
    const timer = setInterval(() => tui.requestRender(), 1000);
    function close() { done(undefined); }
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted) close();

    function activate(target: Target) {
      if (target.op === "close") {
        if (!focus) return close();
        target = { task: focus.task, op: "cancel" };
      }
      if (!target.task) return;
      const { task } = target;
      place.cursor = task;
      if (target.op === "output") return done(task);
      if (target.op === "prompt") {
        if (!place.expanded.delete(task)) place.expanded.add(task);
        place.reveal = true;
        return;
      }
      const step = perform(manager, target);
      if (!step) return;
      focus = deciding(step.focus) ? step.focus : undefined;
      notice = step.notice;
    }
    function scroll(rows: number) {
      place.offset = Math.max(0, Math.min(maxOffset, place.offset + rows));
      place.anchor = undefined;
      place.reveal = false;
    }
    function move(step: number) {
      const list = listed({ running, queued, history: manager.allTasks, view });
      const next = list[(place.cursor ? list.indexOf(place.cursor) : -1) + step];
      if (!next) return;
      place.cursor = next;
      place.reveal = true;
    }
    function input(data: string) {
      const is = (...keys: Parameters<typeof matchesKey>[1][]) => keys.some(key => matchesKey(data, key));
      notice = "";
      if (focus && !actionable(focus.task)) {
        // Its Enter must not act on anything else.
        notice = `#${focus.task.taskId} had already ended.`;
        focus = undefined;
        if (is("enter", "left", "right")) return;
      }
      if (is("escape", "ctrl+c")) return isKeyRepeat(data) ? undefined : activate({ op: "close" });
      if (focus) {
        if (is("left")) focus.op = "cancel";
        else if (is("right")) focus.op = "confirm";
        else if (is("enter") && !isKeyRepeat(data)) activate(focus);
        return;
      }
      if (is("up")) return move(-1);
      if (is("down")) return move(1);
      if (is("pageUp")) return scroll(-Math.max(1, size - 2));
      if (is("pageDown")) return scroll(Math.max(1, size - 2));
      const { cursor: task } = place;
      if (!task || isKeyRepeat(data)) return;
      if (is("enter")) activate({ task, op: task.output ? "output" : "prompt" });
      else if (is("w", "shift+w")) activate({ task, op: "wrap" });
      else if (is("k", "shift+k")) activate({ task, op: "kill" });
    }

    return {
      capturesViewportInput: true,
      invalidate() {},
      dispose() {
        clearInterval(timer);
        signal.removeEventListener("abort", close);
      },
      handleInput(data) {
        if (isKeyRelease(data)) return;
        input(data);
        tui.requestRender();
      },
      handleMouse(event) {
        if (event.type !== "wheel" || !event.wheelDelta) return buttons.mouse(event, activate);
        if (!focus) scroll(event.wheelDelta);
        return { handled: true };
      },
      render(width) {
        if (width < 1) return [];
        notice = ending(running, queued) || notice;
        ({ running, queued } = active(manager.tasks));
        const list = listed({ running, queued, history: manager.allTasks, view });
        if (!place.cursor || !list.includes(place.cursor)) place.cursor = list[Math.min(place.index, list.length - 1)];
        const draw = () => renderList(theme, width, listHeight(tui), {
          running, queued, history: manager.allTasks, view, notice, keyboard: true,
          ...place, focus: focus && actionable(focus.task) ? focus : undefined,
        });
        let result = draw();
        // Keys act on the selected child, so never let it scroll out of view.
        const { offset, visible } = result;
        const headed = visible.filter(b => b.start >= offset);
        if (!focus && visible.length && !(headed.length ? headed : visible).some(b => b.task === place.cursor)) {
          place.cursor = (headed[0] ?? visible[0]).task;
          Object.assign(place, { offset, anchor: undefined });
          result = draw();
        }
        place.index = Math.max(0, list.indexOf(place.cursor!));
        place.reveal = false;
        ({ hits: buttons.hits, maxOffset, size, offset: place.offset, anchor: place.anchor } = result);
        return [...result.lines, theme.fg("dim", "─".repeat(width))];
      },
    };
  });
}
