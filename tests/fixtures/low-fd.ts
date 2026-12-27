import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { closeSync, openSync, readFileSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defaults } from "../../src/config.ts";
import { Manager } from "../../src/manager.ts";
import { runChild } from "../../src/runner.ts";

const ctx = { sessionManager: { getSessionId: () => "low-fd" },
  modelRegistry: { getProviderAuth: async () => undefined } } as unknown as ExtensionContext;
const config = JSON.parse(process.argv[2]);
const manager = new Manager<Awaited<ReturnType<typeof runChild>>>({ ...defaults, concurrency: 1 }, () => {});
const children: ChildProcess[] = [];
subscribe("child_process", data => children.push((data as { process: ChildProcess }).process));
const listeners = () => [process.listenerCount("exit"), process.listenerCount("SIGTERM")];
const before = listeners();

// Exhaust only this parent, after imports. No mocked spawn or uncaught error handler.
const files: number[] = [];
assert.throws(() => {
  while (true) files.push(openSync("/dev/null", "r"));
}, { code: "EMFILE" });

const first = manager.submit("failed spawn", undefined, (...args) =>
  runChild({ emit() {} }, ctx, config, "check", process.cwd(), ...args));
const second = manager.submit("queued", undefined, (...args) => {
  for (const fd of files) closeSync(fd);
  assert.equal(children.length, 1);
  const child = children[0];
  assert.equal(child.pid, undefined);
  assert.ok(!child.stdin && !child.stdout && !child.stderr);
  assert.deepEqual(child.eventNames(), []);
  assert.deepEqual(listeners(), before);
  assert.equal(readFileSync("/proc/thread-self/children", "utf8").trim(), "");
  return runChild({ emit() {} }, ctx, config, "check", process.cwd(), ...args);
});
assert.equal(manager.tasks[1].state, "queued");
const [failure, success] = await manager.collect(true);
assert.ok("error" in failure && failure.taskId === first && !failure.cancelled);
assert.match(failure.error, /EMFILE/);
assert.match(failure.error, /open files/i);
const task = manager.tasks[0];
await task.accounting;
assert.ok(task.finishedAt! - task.startedAt! < 1500, "spawn failure held the slot");
assert.equal(task.cost, 0);
assert.equal(task.workTokens, 0);
assert.equal(task.tokens, undefined);
assert.ok(!task.partial);
assert.equal(manager.failed, 1);
assert.ok("value" in success && success.taskId === second, JSON.stringify(success));
assert.equal(success.value.text, "worker answer");
assert.equal(children.length, 2);
assert.deepEqual(await manager.collect(true), []);
