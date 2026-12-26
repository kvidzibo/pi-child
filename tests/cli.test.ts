import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { openCli, type Command } from "../src/cli.ts";

function invoke(file: string, args: string[], depth = "0") {
  return promisify(execFile)(process.execPath, [file, ...args], {
    env: { ...process.env, PI_SUBAGENT_DEPTH: depth }, timeout: 5000,
  });
}

test("the private CLI preserves argv and rejects invalid and nested requests before dispatch", async t => {
  const commands: Command[] = [];
  const cli = await openCli(async command => {
    commands.push(command);
    if (command.op === "cancel") throw new Error("No active child #" + command.id);
    return "accepted";
  });
  t.after(cli.close);
  if (process.platform !== "win32") assert.equal(statSync(dirname(cli.file)).mode & 0o077, 0);
  const task = "--test 'quoted' \n $PATH; `literal` 🪶";
  const { stdout } = await invoke(cli.file, ["run", "--cwd", "path with spaces", "--standard", "--", task]);
  assert.equal(stdout, "accepted\n");
  await assert.rejects(invoke(cli.file, ["cancel", "42"]), { code: 1, stderr: "No active child #42\n" });
  for (const args of [[], ["run", " "], ["run", "a", "b"], ["run", "--cwd", ""], ["run", "--model", "model"],
    ["run", "--standard", "--standard", "task"], ["wait", "extra"], ["cancel", "0"], ["cancel", "1x"], ["cancel", "9007199254740992"]]) {
    await assert.rejects(invoke(cli.file, args), { code: 1, stderr: /Usage:/ });
  }
  await assert.rejects(invoke(cli.file, ["run", "nested"], "1"), { code: 1, stderr: /Nested Pi/ });
  assert.deepEqual(commands, [
    { op: "run", standard: true, cwd: "path with spaces", task }, { op: "cancel", id: 42 },
  ]);
});

test("a disconnected wait releases its listener; closing one session leaves the other intact", { timeout: 10000 }, async t => {
  const waiting = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const first = await openCli(async (command, signal) => {
    assert.deepEqual(command, { op: "wait" });
    signal.addEventListener("abort", () => disconnected.resolve());
    waiting.resolve();
    await disconnected.promise;
    return "done";
  });
  const second = await openCli(async () => "other session");
  t.after(second.close);
  try {
    const wait = invoke(first.file, ["wait"]);
    const killed = assert.rejects(wait, { killed: true });
    await waiting.promise;
    wait.child.kill();
    await Promise.all([killed, disconnected.promise]);
  } finally {
    first.close();
  }
  assert.equal(existsSync(dirname(first.file)), false);
  assert.equal((await invoke(second.file, ["wait"])).stdout, "other session\n");
});
