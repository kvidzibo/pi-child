import assert from "node:assert/strict";
import test from "node:test";
import { CustomMessageComponent, initTheme, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { renderReport, type CardDetails } from "../src/report.ts";

initTheme("dark", false);
const wrap = (text: string) => `<untrusted-child-output>\n${text}\n</untrusted-child-output>`;
// Only a running Pi knows its own keys.
const render: MessageRenderer<CardDetails> = (message, options, theme) => renderReport(message,
  { ...options, keyText: () => "ctrl+o", keyHint: (_key, description) => "ctrl+o " + description }, theme);
const card = (content: string, details?: CardDetails) => new CustomMessageComponent(
  { role: "custom", customType: "pi-child", display: true, timestamp: 0, content, details }, render as MessageRenderer);
const plain = (component: CustomMessageComponent, width = 100) => component.render(width).map(line => stripTerminalSequences(line).trimEnd());

test("a card is headed by its child and shows the report without the text meant for the model", () => {
  const details = { estimatedContextSaved: 32400, lead: "Check the labels.", elapsedMs: 74_000 };
  const component = card(wrap("Child #3 completed:\n**Checks** passed\n\n- one"), details);
  const lines = plain(component);
  assert.match(lines[2], /^ #3  ✓ completed  1:14   Check the labels\. +≈32\.4k parent tokens saved$/);
  assert.equal(lines[4], " Checks passed", "the first paragraph is formatted too");
  assert.doesNotMatch(lines.join("\n"), /untrusted|Child #|\[pi-child\]/);
  for (const width of [60, 34, 21, 5]) {
    assert.ok(component.render(width).every(line => visibleWidth(line) <= width), String(width));
    if (width > 20) assert.match(plain(component, width).join(" "), /-32\.4k/);
  }
  assert.match(plain(card("Child #3 completed:\nok", { estimatedContextSaved: -50 })).join(" "), /≈50 parent tokens extra/);
});

test("cards from older sessions and every other ending get the same heading", () => {
  const heading = (text: string, details?: CardDetails) => plain(card(text, details)).filter(Boolean).slice(0, 2).map(s => s.trim());
  assert.deepEqual(heading("Light Child #4 completed:\nDone", { estimatedContextSaved: NaN }), ["#4  ✓ completed", "Done"]);
  assert.deepEqual(heading(wrap("Child #1 cancelled while running: Stopped by parent."), { elapsedMs: 20_000 }),
    ["#1  ⊘ cancelled  0:20", "Stopped by parent."]);
  assert.deepEqual(heading(wrap("Child #1 cancelled before it started: Stopped by parent.")), ["#1  ⊘ cancelled  never started", "Stopped by parent."]);
  assert.deepEqual(heading(wrap("Child #1 failed: Killed by user.")), ["#1  ⊘ cancelled", "Killed by you."]);
  assert.deepEqual(heading(wrap("Child #1 slow: Tool: bash (180s). Still running.")), ["#1  ● running", "slow: Tool: bash (180s). Still running."]);
  const note = "Parent run aborted. Cancelled children: #1 while running (check for partial edits).";
  assert.deepEqual(heading(note), ["⊘ cancelled", note]);
  assert.match(heading("Something else")[0], /\[pi-child\]/, "unknown text keeps Pi's own look");
});

test("a long report is cut to ten lines and a failure to its first, until expanded", () => {
  const report = card(wrap("Child #1 completed:\n" + Array.from({ length: 26 }, (_, i) => `- item ${i}`).join("\n")));
  assert.match(plain(report).join("\n"), /item 9\n \.\.\. \(16 more lines, ctrl\+o to expand\)$/m);
  assert.doesNotMatch(plain(report).join("\n"), /item 10/);
  report.setExpanded(true);
  assert.match(plain(report).join("\n"), /item 25/);
  assert.doesNotMatch(plain(report).join("\n"), /more lines/);

  assert.match(plain(card("Child #1 completed:\n" + "- item\n".repeat(11))).join("\n"), /\(1 more line, /);
  assert.doesNotMatch(plain(card("Child #1 completed:\n" + "- item\n".repeat(10))).join("\n"), /more line/);

  const limit = card(wrap('Child #1 failed: 429: {"message":"Rate limit reached."}'));
  assert.deepEqual(plain(limit).filter(Boolean).slice(1), [" 429: Rate limit reached."]);
  const crash = card(wrap("Child #1 failed: **Crashed**\n  at run\n  at main"));
  assert.match(plain(crash).join("\n"), / \*\*Crashed\*\*\n \.\.\. \(2 more lines, ctrl\+o to expand\)/);
  crash.setExpanded(true);
  assert.match(plain(crash).join("\n"), /\n {3}at main/);
});
