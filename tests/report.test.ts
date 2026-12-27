import assert from "node:assert/strict";
import test from "node:test";
import { CustomMessageComponent, initTheme, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { renderReport } from "../src/report.ts";

test("the completion card keeps savings in the header and the Markdown report intact", () => {
  initTheme("dark", false);
  const card = (estimatedContextSaved?: number) => new CustomMessageComponent({
    role: "custom", customType: "pi-child", display: true, timestamp: 0,
    content: "Light Child #3 completed:\n**Checks passed**", details: { estimatedContextSaved },
  }, renderReport as MessageRenderer);
  for (const missing of [undefined, NaN]) {
    assert.doesNotMatch(card(missing).render(80).map(stripTerminalSequences).join(" "), /saved|extra/);
  }
  const component = card(32400);
  const lines = component.render(80).map(stripTerminalSequences);
  assert.match(lines[2], /\[pi-child\]\s+≈32\.4k parent tokens saved $/);
  assert.match(lines.join(" "), /Checks passed/);
  for (const width of [34, 21]) {
    const narrow = component.render(width);
    assert.ok(narrow.every(line => visibleWidth(line) <= width));
    assert.match(narrow.map(stripTerminalSequences).join(" "), /≈32\.4k saved/);
  }
  assert.match(card(-50).render(80).map(stripTerminalSequences).join(" "), /≈50 parent tokens extra/);
});
