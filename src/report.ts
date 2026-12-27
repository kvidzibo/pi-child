import { getMarkdownTheme, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Spacer, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatSavings } from "./overview.ts";

// Keep estimates in UI metadata, never in the report supplied to the model.
export const renderReport: MessageRenderer<{ estimatedContextSaved?: number }> = (message, { outputPad }, theme) => {
  const saved = message.details?.estimatedContextSaved;
  if (saved === undefined || !Number.isSafeInteger(saved) || typeof message.content !== "string") return;
  const box = new Box(outputPad, 1, text => theme.bg("customMessageBg", text));
  const label = theme.fg("customMessageLabel", theme.bold("[pi-child]"));
  box.addChild({
    invalidate() {},
    render(width) {
      const long = formatSavings(theme, saved, true);
      const space = width - visibleWidth(label);
      const stat = visibleWidth(long) < space ? long : formatSavings(theme, saved);
      const gap = space - visibleWidth(stat);
      return gap > 0 ? [label + " ".repeat(gap) + stat] : [truncateToWidth(label, width), truncateToWidth(stat, width)];
    },
  });
  box.addChild(new Spacer(1));
  box.addChild(new Markdown(message.content, 0, 0, getMarkdownTheme(), { color: text => theme.fg("customMessageText", text) }));
  return box;
};
