import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { cliFile, openCli, type Command } from "../src/cli.ts";

function invoke(session: string, args: string[], depth = "0") {
  return promisify(execFile)(process.execPath, [cliFile, ...args], {
    env: { ...process.env, PI_SESSION_ID: session, PI_SUBAGENT_DEPTH: depth }, timeout: 5000,
  });
}

test("the private CLI preserves argv and rejects invalid and nested requests before dispatch", async t => {
  const commands: Command[] = [];
  const cli = await openCli("parent.test", async command => {
    commands.push(command);
    if (command.op === "cancel") throw new Error("No active child #" + command.id);
    return "accepted";
  });
  t.after(cli.close);
  if (process.platform !== "win32") assert.equal(statSync(dirname(cli.address)).mode & 0o077, 0);
  const task = "--test 'quoted' \n $PATH; `literal` 🪶";
  const { stdout } = await invoke("parent.test", ["run", "--cwd", "path with spaces", "--model", "fixture/a:b", "--", task]);
  assert.equal(stdout, "accepted\n");
  await assert.rejects(invoke("parent.test", ["cancel", "42"]), { code: 1, stderr: "No active child #42\n" });
  for (const args of [[], ["run", " "], ["run", "a", "b"], ["run", "--cwd", ""], ["run", "--model", "model"], ["run", "--model", "", "task"],
    ["run", "--standard", "task"], ["wait", "extra"], ["cancel", "0"], ["cancel", "1x"], ["cancel", "9007199254740992"]]) {
    await assert.rejects(invoke("parent.test", args), { code: 1, stderr: /Usage:/ });
  }
  await assert.rejects(invoke("parent.test", ["run", "nested"], "1"), { code: 1, stderr: /Nested Pi/ });
  assert.deepEqual(commands, [
    { op: "run", cwd: "path with spaces", model: "fixture/a:b", task }, { op: "cancel", id: 42 },
  ]);
});

test("a disconnected wait releases its listener; closing one session leaves the other intact", { timeout: 10000 }, async t => {
  const waiting = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const first = await openCli("first", async (command, signal) => {
    assert.deepEqual(command, { op: "wait" });
    signal.addEventListener("abort", () => disconnected.resolve());
    waiting.resolve();
    await disconnected.promise;
    return "done";
  });
  const second = await openCli("second", async () => "other session");
  t.after(second.close);
  try {
    const wait = invoke("first", ["wait"]);
    const killed = assert.rejects(wait, { killed: true });
    await waiting.promise;
    wait.child.kill();
    await Promise.all([killed, disconnected.promise]);
  } finally {
    first.close();
  }
  if (process.platform !== "win32") assert.equal(existsSync(dirname(first.address)), false);
  await assert.rejects(invoke("first", ["wait"]), { code: 1, stderr: /session unavailable/ });
  assert.equal((await invoke("second", ["wait"])).stdout, "other session\n");
});

test("reopening a session keeps its new CLI when the old one closes late", async t => {
  const old = await openCli("same", async () => "old");
  const current = await openCli("same", async () => "new");
  t.after(current.close);
  assert.notEqual(current.address, old.address);
  old.close();
  assert.equal((await invoke("same", ["wait"])).stdout, "new\n");
});
