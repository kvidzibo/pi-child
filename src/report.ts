import { getMarkdownTheme, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Spacer, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { cleanPrompt, duration, failure, formatSavings, states } from "./format.ts";

// Shown only to the user. The report itself goes to the model unchanged.
export interface CardDetails {
  estimatedContextSaved?: number;
  lead?: string;
  elapsedMs?: number;
}

const collapsedRows = 10;
// truncateToWidth() resets all styles, including the background of the card.
const cut = (text: string, width: number) => stripTerminalSequences(truncateToWidth(text, width, "…"));

// Number and state come from the text, which older sessions have too. The tags
// around it protect the model, and their HTML block would also keep the first
// paragraph from being formatted.
function parse(content: string) {
  const text = content.replace(/^<untrusted-child-output>\n/, "").replace(/\n<\/untrusted-child-output>$/, "");
  // One note names every child that ended with the parent run.
  if (/^Parent run (?:aborted|ended)\. /.test(text)) return { state: "cancelled", body: text } as const;
  const heading = /^(?:(?:Light|Standard) )?Child #(\d+) (?:(completed|failed|cancelled)(?: while running| before it started)?:\s*)?/.exec(text);
  if (!heading) return;
  const [prefix, taskId, ended] = heading;
  const id = "#" + taskId;
  const body = text.slice(prefix.length);
  if (ended === "failed" && body.trim() === "Killed by user.") return { id, state: "cancelled", body: "Killed by you." } as const;
  // Without a state, it is a notice about a slow child.
  const state = (ended ?? "running") as "running" | "completed" | "failed" | "cancelled";
  return { id, state, body, unstarted: prefix.includes("before it started") };
}

export const renderReport: MessageRenderer<CardDetails> = (message, { expanded, outputPad, keyText, keyHint }, theme) => {
  const card = typeof message.content === "string" ? parse(message.content) : undefined;
  if (!card) return;
  const { lead, elapsedMs, estimatedContextSaved } = message.details ?? {};
  const saved = Number.isSafeInteger(estimatedContextSaved) ? estimatedContextSaved : undefined;
  const muted = (text: string) => theme.fg("muted", text);
  const box = new Box(outputPad, 1, text => theme.bg("customMessageBg", text));
  box.addChild({
    invalidate() {},
    render(width) {
      const [color, icon] = states[card.state];
      const time = card.unstarted ? "never started" : Number.isFinite(elapsedMs) ? duration(elapsedMs!) : "";
      const left = [card.id && theme.fg("customMessageLabel", theme.bold(card.id)),
        theme.fg(color, `${icon} ${card.state}`), time && muted(time)].filter(Boolean).join("  ");
      const space = width - visibleWidth(left);
      let stat = saved === undefined ? "" : formatSavings(theme, saved, true);
      // Leave room for the task before spelling out the savings.
      if (stat && space - visibleWidth(stat) < (lead ? 40 : 2)) stat = formatSavings(theme, saved!);
      if (stat && space - visibleWidth(stat) < 2) return [truncateToWidth(left, width), truncateToWidth(stat, width)];
      const room = space - visibleWidth(stat) - 3 - (stat ? 2 : 0);
      const task = lead && room >= 12 ? "   " + theme.fg("customMessageText", cut(cleanPrompt(lead), room)) : "";
      return [truncateToWidth(left + task + " ".repeat(Math.max(0, space - visibleWidth(task + stat))) + stat, width)];
    },
  });
  box.addChild(new Spacer(1));
  const text = cleanPrompt(card.body).replace(/\r\n?/g, "\n").trim();
  const failed = card.state === "failed";
  const markdown = failed ? undefined : new Markdown(text, 0, 0, getMarkdownTheme(), { color: line => theme.fg("customMessageText", line) });
  const plain = (value: string, width: number) => wrapTextWithAnsi(value, Math.max(2, width))
    .map(line => truncateToWidth(theme.fg("error", line), width, ""));
  box.addChild({
    invalidate() { markdown?.invalidate(); },
    render(width) {
      const all = markdown ? markdown.render(width) : plain(text, width);
      if (expanded) return all;
      const short = markdown ? all : plain(failure(text), width);
      const rows = short.length > collapsedRows + 1 ? short.slice(0, collapsedRows) : short;
      // Without its JSON wrapper, a short failure says everything.
      const hidden = markdown || text.includes("\n") ? all.length - rows.length : short.length - rows.length;
      if (hidden <= 0) return rows;
      const hint = keyText("app.tools.expand") && muted(", ") + keyHint("app.tools.expand", "to expand");
      return [...rows, ...wrapTextWithAnsi(muted(`... (${hidden} more line${hidden === 1 ? "" : "s"}`) + hint + muted(")"), width)];
    },
  });
  return box;
};
