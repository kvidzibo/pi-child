import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { cases, logAnswer, suite } from "../eval/cases.ts";
import { intact, measure, peeked, replies, searches, summarize, type Row } from "../eval/measure.ts";

const at = (second: number) => new Date(second * 1000).toISOString();
const bash = (second: number, command: string, input: number) => ({
  type: "message", id: String(second), parentId: null, timestamp: at(second),
  message: { role: "assistant", content: [{ type: "toolCall", id: "c", name: "bash", arguments: { command } }],
    usage: { input, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } } },
}) as unknown as SessionEntry;
const stats = (tasks: object[]) => ({ type: "custom", customType: "pi-child-stats", timestamp: at(90), data: { tasks } }) as unknown as SessionEntry;

test("eval counts searches, not filters or delegated text", () => {
  assert.deepEqual(searches("node '/tmp/x/pi-child.cjs' run 'Look; rg foo'; rg -n bar src | head"), ["rg -n bar src "]);
  assert.deepEqual(searches("node '/tmp/x/pi-child.cjs' run --cwd '/a b' --standard -- '- Check; rg foo src'"), []);
  assert.deepEqual(searches(`node '/tmp/x/pi-child.cjs' run 'Check the caller'"'"'s code; rg foo src'`), []);
  assert.deepEqual(searches("rg 'foo|spawnTask' src | head"), ["rg 'foo|spawnTask' src "]);
  assert.deepEqual(searches("npm test | grep fail"), []);
});

test("eval reads every stats entry and compares parent searches with its children", () => {
  const parent = [
    bash(1, "rg early src", 100),
    bash(10, "node '/tmp/x/pi-child.cjs' run 'Find it'", 200),
    bash(15, "rg unrelated src", 300),
    bash(30, "rg spawnTask src", 400),
    stats([{ output: "ok", cost: 0.75 }]), stats([{ output: "long\n[Child output truncated] Transcript: x", cost: 0.75, partial: true }]),
  ];
  const children = [[bash(11, "rg spawnTask .", 10), bash(20, "ls", 20), bash(40, "rg unrelated src", 20)]];
  const result = measure("known", parent, children);
  assert.deepEqual(result, { launches: 2, missed: false, needless: true, whileRunning: 2, repeated: 1, cutOff: 1,
    cost: 3.5, partialCost: true, childCost: 1.5, contextGrowth: 300 });
  assert.equal(measure("search", [bash(1, "ls", 1)], []).missed, true);
  // A retry leaves two transcripts for one launch.
  assert.equal(measure("search", [parent[0], parent[4]], [children[0], children[0]]).launches, 1);
  // A killed parent leaves no stats, only the CLI's reply and the transcripts.
  const reply = { type: "message", id: "r", parentId: null, timestamp: at(11), message: { role: "toolResult", toolCallId: "c", toolName: "bash",
    content: [{ type: "text", text: "Child #1 accepted.\nChild #2 accepted.\n" }], isError: false, timestamp: 0 } } as SessionEntry;
  const killed = measure("search", [parent[1], reply], children);
  assert.deepEqual([killed.launches, killed.childCost], [2, 1.5]);
  // Cut off in a later turn: the first turn's stats don't cover the second launch.
  assert.equal(measure("search", [parent[1], reply, stats([{ cost: 0.5 }])], children).launches, 2);
  assert.equal(measure("known", [parent[1]], children).needless, true);
  assert.equal(measure("log", [bash(1, "grep -hE \"pi-child.cjs' run |accepted\" sessions/*", 1), reply], []).launches, 0);
  assert.equal(peeked([parent, ...children]), false);
  assert.equal(peeked([[bash(1, "cat /extension/index.ts", 1)]]), true);
  assert.equal(peeked([[bash(1, "cat ../extension/index.ts", 1)]]), true);
  assert.equal(peeked([[bash(1, "cd .. && cat extension/src/cli.ts", 1)]]), true);
  assert.equal(peeked([[bash(1, "ls src/extension /work/extension", 1)]]), false);
  const cli = "node '/extension/src/pi-child.cjs'";
  assert.equal(peeked([[bash(1, `${cli} run --cwd /work 'Find it'; ${cli} wait`, 1)]]), false);
  assert.equal(peeked([[bash(1, `timeout 660 ${cli} wait`, 1)]]), false);
  assert.equal(peeked([[bash(1, `${cli} wait; cat /extension/src/manager.ts`, 1)]]), true);
  assert.equal(peeked([[bash(1, "grep node /extension/src/pi-child.cjs\nwait", 1)]]), true);
  assert.equal(peeked([[bash(1, "grep node /extension/src/pi-child.cjs run", 1)]]), true);
});

test("eval rejects cut-off transcripts and sessions without guidance", () => {
  const system = { type: "message", id: "s", parentId: null, timestamp: at(0), message: { role: "system", content: "node '/tmp/x/pi-child.cjs' run TASK" } } as unknown as SessionEntry;
  const end = bash(5, "ls", 1) as SessionEntry & { type: "message" };
  Object.assign(end.message, { content: [], stopReason: "stop" });
  const ask = { type: "message", id: "u", parentId: null, timestamp: at(1), message: { role: "user", content: "Go" } } as unknown as SessionEntry;
  assert.equal(intact([system, ask, end], []), true);
  assert.equal(intact([ask, end], []), false);
  assert.equal(intact([system, ask, bash(5, "ls", 1)], []), false);
  assert.equal(intact([system, ask, end], [[end]]), false);
  assert.equal(intact([system, ask, end, stats([{}])], [[end]]), true);
  // A chat needs a reply to every prompt. A later stop for the same prompt replaces its reply.
  const say = (text: string) => ({ ...end, message: { ...end.message, content: [{ type: "text", text }] } }) as SessionEntry;
  const chat = [system, ask, say("first"), say("first, revised"), ask, say("second")];
  assert.deepEqual(replies(chat), ["first, revised", "second"]);
  assert.equal(intact(chat, [], 2), true);
  assert.equal(intact(chat, [], 3), false);
});

test("eval grades the log answer exactly", () => {
  const want = logAnswer();
  assert.equal(cases.log.grade!("Done {x}\n" + JSON.stringify(want), ""), true);
  assert.equal(cases.log.grade!(JSON.stringify({ ...want, children: want.children - 1 }), ""), false);
  assert.equal(cases.log.grade!(JSON.stringify({ ...want, cost: want.cost + 0.001 }), ""), false);
  assert.equal(cases.log.grade!(JSON.stringify({ ...want, overlap: want.overlap.toReversed() }), ""), false);
  assert.equal(cases.log.grade!("no answer", ""), false);
});

test("eval applies the pass rule to complete suites only", () => {
  const rows = (["old", "new"] as const).flatMap(variant => suite.flatMap(name => [1, 2].map(rep => ({
    model: "astra", variant, case: name, rep, correct: true, seconds: 1, launches: 0, missed: false, needless: false,
    whileRunning: 0, repeated: 0, cutOff: 0, cost: 0, partialCost: false, damaged: false, childCost: 0, contextGrowth: 0,
  } satisfies Row))));
  const result = (changed: Row[]) => summarize(changed)[0].result;
  const edit = (from: number, patch: Partial<Row>) => rows.map((row, i) => i === from ? { ...row, ...patch } : row);
  assert.equal(result(rows), "PASS");
  assert.equal(result(rows.slice(1)), "INCOMPLETE");
  assert.equal(result(edit(14, { damaged: true })), "INCOMPLETE");
  assert.match(result(edit(12, { correct: false })), /fell from 12 to 11/);
  assert.equal(result(edit(12, { correct: false }).map((row, i) => i === 0 ? { ...row, correct: false } : row)), "PASS");
  assert.match(result(edit(14, { needless: true })), /used a child/);
});
