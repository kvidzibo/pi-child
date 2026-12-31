import assert from "node:assert/strict";
import test from "node:test";
import { executionSeconds, messageText } from "./fixtures/delegation.ts";
import { stalledDelegation } from "./fixtures/stalls.ts";

test("a continuously streaming worker is retried once within one launch", { timeout: 30000 }, async t => {
  const { streams, workers, result } = await stalledDelegation(t, "recover");
  assert.ok(streams[0].destroyed && !streams[0].writableEnded, "the slow request must be interrupted before its answer");
  for (const worker of workers) assert.match(messageText(worker.messages.at(-1).content), /Assigned task:.*run the check/s);
  assert.ok(executionSeconds(workers[1]) < executionSeconds(workers[0]), "retry must spend the original budget");
  assert.match(result, /Child #\d+ completed:.*worker answer/s);
  assert.doesNotMatch(result, /partial answer/);
});

test("a slow retry warns the waiting parent before it is aborted without another attempt", { timeout: 30000 }, async t => {
  const { streams, warnings, result } = await stalledDelegation(t, "exhaust");
  assert.match(warnings, /Child #1\b/i);
  assert.match(warnings, /retry|second attempt|attempt 2/i);
  assert.doesNotMatch(warnings, /partial answer/);
  assert.ok(streams.every(res => res.destroyed && !res.writableEnded));
  assert.match(result, /Child #\d+ failed:/);
  assert.doesNotMatch(result, /partial answer/);
});
