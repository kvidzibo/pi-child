import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, truncateToWidth, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { defaultView, type View } from "./view.ts";

const fields = [
  ["completed", "Completed"], ["failed", "Failed"], ["cancelled", "Cancelled"], ["queued", "Queued"],
  ["prompt", "Prompt"], ["model", "Model", "gpt-6.3-astra"], ["thinking", "Thinking", "high"],
  ["elapsed", "Elapsed time", "1:23"], ["activity", "Activity", "Thinking 0:11"],
  ["toolCalls", "Tool calls", "6 tool calls"], ["context", "Context", "ctx 18.5k/128k (14%)"],
  ["tokens", "Tokens", "131,920 tokens"], ["cost", "Cost", "≈$1.284"],
  ["saved", "Saved tokens", "-32.4k"],
] as const;
const fullHeight = fields.length + 8;
const prompts = ["full", "twoLines", "lead"] as const;
type Counts = Record<"completed" | "failed" | "cancelled" | "queued", number>;
type Result = "save" | "cancel" | undefined;

export class ViewEditor {
  view: View;
  private selected = 0;
  private pressed?: string;
  private x = 0;
  private y = 0;
  private maxOffset = 0;
  private pageSize = 1;
  private visibleFields: number = fields.length;
  offset = 0;
  private hits: { x: number; end: number; y: number; id: string }[] = [];

  constructor(current: View) {
    this.view = { ...current };
  }

  private choice(key: keyof View) {
    return key === "prompt" ? prompts.indexOf(this.view.prompt) : Number(!this.view[key]);
  }

  private change(row: number, index?: number): Result {
    this.selected = row;
    const key = fields[row][0];
    const length = key === "prompt" ? prompts.length : 2;
    index ??= (this.choice(key) + 1) % length;
    if (index < 0 || index >= length || index === this.choice(key)) return;
    if (key === "prompt") this.view.prompt = prompts[index];
    else this.view[key] = !index;
    this.offset = 0;
  }

  private scroll(delta: number): undefined {
    this.offset = Math.max(0, Math.min(this.maxOffset, this.offset + delta));
  }

  input(data: string): Result {
    if (isKeyRelease(data)) return;
    if (matchesKey(data, "pageUp")) return this.scroll(-this.pageSize);
    if (matchesKey(data, "pageDown")) return this.scroll(this.pageSize);
    if (isKeyRepeat(data) && !matchesKey(data, "up") && !matchesKey(data, "down")) return;
    if (matchesKey(data, "enter")) return "save";
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return "cancel";
    if (matchesKey(data, "r") || matchesKey(data, "shift+r")) return this.activate("reset");
    if (matchesKey(data, "space")) return this.change(this.selected);
    const step = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1 : 0;
    const side = matchesKey(data, "left") ? -1 : matchesKey(data, "right") ? 1 : 0;
    if (side) return this.change(this.selected, this.choice(fields[this.selected][0]) + side);
    this.selected = (this.selected + step + fields.length) % fields.length;
  }

  mouse(event: TuiMouseEvent, edit: (result: Result) => void) {
    if (event.type === "wheel" && event.wheelDelta) {
      const step = Math.sign(event.wheelDelta);
      if (event.y >= this.y && this.visibleFields < fields.length) {
        // The selected field anchors the bottom of a scrolled settings list.
        const last = Math.max(this.visibleFields - 1, this.selected);
        if (step > 0) this.selected = Math.min(fields.length - 1, last + 1);
        else if (this.selected >= this.visibleFields) this.selected--;
      } else if (this.maxOffset) this.scroll(event.wheelDelta);
      else return;
      return { handled: true };
    }
    if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return;
    const x = event.x - this.x, y = event.y - this.y;
    const choice = this.hits.find(h => y === h.y && x >= h.x && x < h.end)?.id;
    if (event.type === "press") this.pressed = choice;
    else {
      if (choice && choice === this.pressed && (event.clickCount ?? 1) === 1) edit(this.activate(choice));
      this.pressed = undefined;
    }
    if (choice) return { handled: true };
  }

  private activate(id: string): Result {
    if (id === "save" || id === "cancel") return id;
    if (id === "reset") {
      this.view = { ...defaultView };
      this.selected = 0;
      this.offset = 0;
      return;
    }
    const [row, choice] = id.split(":").map(Number);
    return this.change(row, choice);
  }

  // Full layout: settings, two section headings, divider, title,
  // three spacers and help. Short terminals drop headings and spacers first.
  height(available: number) {
    return available >= fullHeight ? fullHeight : Math.min(available, fields.length + 2);
  }

  render(theme: ExtensionUIContext["theme"], width: number, height: number, counts: Counts,
    preview: { x: number; y: number; pageSize: number; maxOffset: number; offset: number }) {
    this.x = preview.x;
    this.y = preview.y;
    this.pageSize = preview.pageSize;
    this.maxOffset = preview.maxOffset;
    this.offset = preview.offset;
    const lines: string[] = [];
    this.hits = [];
    const full = height >= fullHeight;
    const muted = (s: string) => theme.fg("muted", s);
    const fit = (s: string, n = width, pad = false) => truncateToWidth(s, n, "…", pad);
    const hit = (id: string, x: number, text: string) => {
      this.hits.push({ id, x, end: x + visibleWidth(text), y: lines.length });
      return text;
    };
    if (full) lines.push(theme.fg("dim", "─".repeat(width)));
    if (height >= 2) {
      const title = theme.fg("accent", theme.bold("Pi Child")) + muted(" · ") + theme.fg("accent", theme.bold("Children list"));
      const actions = width >= 63 ? ["R  defaults", "Enter  save", "Esc  cancel"] : ["R reset", "↵ save", "Esc cancel"];
      const start = width - actions.join("   ").length;
      const buttons = start > visibleWidth(title) ? actions.map((label, i) => {
        const x = start + actions.slice(0, i).join("   ").length + (i ? 3 : 0);
        return theme.fg(i === 1 ? "accent" : "muted", hit(["reset", "save", "cancel"][i], x, label));
      }).join("   ") : "";
      lines.push(buttons ? fit(title, start, true) + buttons : fit("View  ↵ save Esc cancel"));
    }

    // Drop the help line if that lets every field fit without scrolling.
    const help = height >= 4 && height - lines.length !== fields.length;
    const rows = Math.min(fields.length, height - lines.length - Number(help));
    this.visibleFields = rows;
    const offset = Math.max(0, this.selected - rows + 1);
    const compact = width < 37;
    const cell = width >= 48 ? 10 : 7;
    const labelWidth = compact ? Math.max(0, Math.min(18, width - 7)) : Math.min(18, width - 3 * cell);
    for (let i = offset; i < offset + rows; i++) {
      const [key, label, sample] = fields[i];
      if (full && key === "completed") lines.push("", fit(theme.bold("List") + muted("   Running children and warnings are always shown.")));
      if (full && key === "prompt") lines.push("", fit(theme.bold("Details") + muted("   ID and status stay visible.")));
      const active = i === this.selected;
      const selected = this.choice(key);
      const names = key === "prompt" ? ["Full", "2 lines", "Lead"] : ["Show", "Hide"];
      const prefix = (active ? "→ " : "  ") + label;
      let line = hit(String(i), 0, theme.fg(active ? "accent" : "text", fit(prefix, labelWidth, true)));
      for (const [j, name] of names.entries()) {
        if (compact && j !== selected) continue;
        const text = compact ? name : (" " + name).padEnd(cell);
        const value = j === selected ? theme.bold(theme.fg("accent", text)) : muted(text);
        line += hit(compact ? String(i) : i + ":" + j, visibleWidth(line),
          !active && j === selected ? theme.bg("selectedBg", value) : value);
      }
      if (width >= 56) {
        const count = key in counts ? counts[key as keyof Counts] : 0;
        const example = sample ?? (key === "prompt" ? ["Wrap to width", "Up to two rows", "First sentence"][selected]
          : count + (count === 1 ? " child" : " children"));
        line += muted(" ".repeat((3 - names.length) * cell + 2) + example);
      }
      lines.push(active ? theme.bg("selectedBg", fit(line, width, true)) : fit(line));
    }
    if (full) lines.push("");
    if (help) lines.push(muted(fit("↑↓ item   ←→ change   Space toggle" + (this.maxOffset ? "   PgUp/PgDn scroll preview" : ""))));
    return lines;
  }
}
