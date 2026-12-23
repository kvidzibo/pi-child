import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defaults } from "../src/config.ts";
import { launchOptions } from "../src/launch.ts";
import { Manager } from "../src/manager.ts";
import { runChild } from "../src/runner.ts";

const config = { ...defaults, model: "fixture/worker", thinking: "off" };
const posix = { skip: process.platform === "win32", timeout: 12_000 };

async function until<T>(check: () => T | Promise<T>, signal: AbortSignal, ms = 5000) {
  const deadline = performance.now() + ms;
  do {
    const result = await check();
    if (result) return result;
    await delay(15, undefined, { signal });
  } while (performance.now() < deadline);
  assert.fail("Timed out waiting for process fixture");
}

function running(pid: number) {
  try {
    // An orphan killed by the process group can remain a zombie in CI containers.
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z");
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-child-cancel-"));
  const ready = join(dir, "ready");
  async function pids() {
    const value = await readFile(ready, "utf8").catch(error => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return /^\d+ \d+\n$/.test(value) ? value.trim().split(" ").map(Number) : undefined;
  }
  t.after(async () => {
    for (const pid of await pids() ?? []) {
      if (running(pid)) try { process.kill(pid, "SIGKILL"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    await rm(dir, { recursive: true, force: true });
  });
  const script = `
    const leaf = spawn(process.execPath, ["-e", ${JSON.stringify(`
      process.on("SIGTERM", () => {});
      require("node:fs").writeFileSync(${JSON.stringify(ready)}, process.argv[1] + " " + process.pid + "\\n");
      setInterval(() => { process.stderr.write("still writing\\n") }, 25);
    `)}, String(process.pid)], { stdio: ["ignore", "inherit", "inherit"] });
    leaf.unref();
  `;
  return { dir, script, ready: () => until(pids, t.signal) };
}

function launch(code: string, cwd: string, signal: AbortSignal) {
  return launchOptions({ ...config, launchArgsCommand: [process.execPath, "-e",
    `const { spawn } = require("node:child_process"); ${code}`] }, cwd, signal);
}

for (const exitFirst of [false, true]) {
  test(`launcher cancellation kills descendants ${exitFirst ? "after" : "before"} direct exit`, posix, async t => {
    const f = await fixture(t);
    const controller = new AbortController();
    const reason = new Error("launcher cancelled");
    const result = launch(f.script + (exitFirst ? "" : "setInterval(() => {}, 1000);"), f.dir, controller.signal);
    const rejected = assert.rejects(result, error => error === reason);
    const [parent, descendant] = await f.ready();
    if (exitFirst) await until(() => !running(parent), t.signal);
    else assert.ok(running(parent));
    assert.ok(running(descendant));
    controller.abort(reason);
    await rejected;
    await until(() => !running(parent) && !running(descendant), t.signal, 1500);
  });
}

test("interrupting a print-mode parent does not orphan its detached launch group", posix, async t => {
  const f = await fixture(t);
  const launchModule = new URL("../src/launch.ts", import.meta.url).href;
  const code = `const { spawn } = require("node:child_process"); ${f.script} setInterval(() => {}, 1000);`;
  const parent = spawn(process.execPath, ["--input-type=module", "-e", `
    import { launchOptions } from ${JSON.stringify(launchModule)};
    await launchOptions({launchArgsCommand: [process.execPath, "-e", ${JSON.stringify(code)}]},
      process.cwd(), new AbortController().signal);
  `], { cwd: f.dir, stdio: "inherit" });
  t.after(() => { parent.kill("SIGKILL"); });
  const [launcher, descendant] = await f.ready();
  parent.kill("SIGINT");
  await until(() => parent.signalCode === "SIGINT" && !running(launcher) && !running(descendant), t.signal, 2000);
});

test("direct exit bounds launcher draining even when an inherited pipe keeps writing", posix, async t => {
  const f = await fixture(t);
  const result = launch(f.script + 'console.log(JSON.stringify({ args: ["--no-skills"] }));', f.dir, t.signal);
  const [, descendant] = await f.ready();
  assert.deepEqual(await result, { args: ["--no-skills"], env: {} });
  await until(() => !running(descendant), t.signal, 1500);
});

test("real Pi worker cancellation kills a TERM-ignoring descendant holding stdout and releases the slot", posix, async t => {
  const f = await fixture(t);
  const extension = join(f.dir, "worker.mjs");
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  const oldOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = f.dir;
  process.env.PI_OFFLINE = "1";
  t.after(() => {
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgent;
    if (oldOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = oldOffline;
  });
  await writeFile(join(f.dir, "models.json"), JSON.stringify({ providers: { fixture: {
    api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "test", models: [{ id: "worker" }],
  } } }));
  await writeFile(extension, `
    import { spawn } from "node:child_process";
    export default function(pi) {
      pi.on("session_start", () => {
        ${f.script}
        return new Promise(() => setInterval(() => {}, 1000));
      });
    }
  `);
  const ctx = {
    hasUI: false, modelRegistry: { getRegisteredProviderIds: () => [] }, sessionManager: { getSessionId: () => "test" },
  } as unknown as ExtensionContext;
  const worker = { ...config, launchArgsCommand: [process.execPath, "-e", `console.log(${JSON.stringify(JSON.stringify({
    args: ["-e", extension],
  }))});`] };
  const manager = new Manager({ ...defaults, concurrency: 1 }, () => {});
  const controller = new AbortController();
  const first = manager.submit("worker", AbortSignal.any([controller.signal, t.signal]), signal =>
    runChild(ctx, worker, "hold the slot", f.dir, signal));
  const second = manager.submit("queued", t.signal, async () => "slot reused");
  const [parent, descendant] = await f.ready();
  assert.ok(running(parent));
  assert.equal(manager.tasks[1]?.state, "queued");
  controller.abort(new Error("worker cancelled"));
  assert.deepEqual(await manager.collect(true), [
    { taskId: first, error: "worker cancelled", cancelled: true },
    { taskId: second, value: "slot reused" },
  ]);
  await until(() => !running(parent) && !running(descendant), t.signal, 1500);
});
