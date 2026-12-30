import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defaults } from "../src/config.ts";
import { launchPlan } from "../src/context.ts";
import { Manager } from "../src/manager.ts";
import { spawnTask, waitForTask } from "../src/process.ts";
import { runChild } from "../src/runner.ts";
import { defaultStalls } from "../src/stall-settings.ts";

const config = { model: "fixture/worker", thinking: "off", provider: "fixture", requiresProvider: false,
  api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1" };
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

async function fixture(t: TestContext, stdio: "inherit" | "ignore" = "inherit") {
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
    `)}, String(process.pid)], { stdio: ["ignore", "${stdio}", "${stdio}"] });
    leaf.unref();
  `;
  return { dir, script, ready: () => until(pids, t.signal) };
}

async function startTask(script: string, cwd: string, signal: AbortSignal) {
  const code = `const { spawn } = require("node:child_process"); ${script}`;
  const child = await spawnTask(process.execPath, ["-e", code], { cwd, env: process.env });
  child.stdin.end();
  child.stdout.resume();
  child.stderr.resume();
  return waitForTask(child, signal);
}

for (const exitFirst of [false, true]) {
  test(`task cancellation kills descendants ${exitFirst ? "after" : "before"} direct exit`, posix, async t => {
    const f = await fixture(t);
    const controller = new AbortController();
    const reason = new Error("task cancelled");
    const result = startTask(f.script + (exitFirst ? "" : "setInterval(() => {}, 1000);"), f.dir, controller.signal);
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

for (const signal of ["SIGTERM", "SIGKILL"] as const) {
  test(`${signal === "SIGTERM" ? "nonzero" : "signaled"} exit kills descendants with independent stdio`, posix, async t => {
    const f = await fixture(t, "ignore");
    const result = startTask(`
      process.on("SIGTERM", () => process.exit(7));
      ${f.script}
      setInterval(() => {}, 1000);
    `, f.dir, t.signal);
    const [parent, descendant] = await f.ready();
    assert.ok(running(descendant));
    process.kill(parent, signal);
    assert.deepEqual(await result, signal === "SIGTERM" ? { code: 7, termination: null } : { code: null, termination: signal });
    await until(() => !running(descendant), t.signal, 1500);
  });
}

for (const [code, survives] of [[0, true], [143, false], [7, false]] as const) {
  test(`a detached background job ${survives ? "survives" : "stops on"} exit ${code}`, posix, async t => {
    if (!survives && process.platform !== "linux") return t.skip("Only Linux can find it after the worker exits.");
    const f = await fixture(t, "ignore");
    const controller = new AbortController();
    const result = startTask(f.script.replace("{ stdio:", "{ detached: true, stdio:") + (code === 143
      ? "process.on('SIGTERM', () => process.exit(143)); setInterval(() => {}, 1000);"
      : `const ready = setInterval(() => { if (require("node:fs").existsSync("ready")) process.exit(${code}); }, 10);`),
      f.dir, controller.signal);
    const settled = code === 143 ? assert.rejects(result, /cancelled/) : result;
    const [, job] = await f.ready();
    if (code === 143) controller.abort(new Error("cancelled"));
    await settled;
    assert.equal(running(job), survives);
  });
}

test("cleanup after exit never signals a process that reused the worker's PID", posix, async t => {
  const other = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  t.after(() => { other.kill("SIGKILL"); });
  const child = await spawnTask(process.execPath, ["-e", "process.exit(7)"], { cwd: tmpdir(), env: process.env });
  Object.defineProperty(child, "pid", { value: other.pid });
  assert.deepEqual(await waitForTask(child, t.signal), { code: 7, termination: null });
  await delay(100);
  assert.ok(running(other.pid!));
});

test("interrupting a print-mode parent does not orphan its detached task group", posix, async t => {
  const f = await fixture(t, "ignore");
  const processModule = new URL("../src/process.ts", import.meta.url).href;
  // Pi's shells are in their own process group.
  const script = f.script.replace("{ stdio:", "{ detached: true, stdio:");
  const code = `const { spawn } = require("node:child_process"); ${script} setInterval(() => {}, 1000);`;
  const parent = spawn(process.execPath, ["--input-type=module", "-e", `
    import { spawnTask, waitForTask } from ${JSON.stringify(processModule)};
    const child = await spawnTask(process.execPath, ["-e", ${JSON.stringify(code)}], { cwd: process.cwd(), env: process.env });
    await waitForTask(child, new AbortController().signal);
  `], { cwd: f.dir, stdio: "inherit" });
  t.after(() => { parent.kill("SIGKILL"); });
  const [worker, descendant] = await f.ready();
  parent.kill("SIGINT");
  await until(() => parent.signalCode === "SIGINT" && !running(worker) && !running(descendant), t.signal, 2000);
});

test("direct exit bounds draining even when an inherited pipe keeps writing", posix, async t => {
  const f = await fixture(t);
  const result = startTask(f.script, f.dir, t.signal);
  const [, descendant] = await f.ready();
  assert.deepEqual(await result, { code: 0, termination: null });
  await until(() => !running(descendant), t.signal, 1500);
});

test("cancelling a child does not wait for a pending preset lookup", async () => {
  const controller = new AbortController();
  const pending = launchPlan({
    emit(channel, payload) {
      assert.equal(channel, "pi-context:launch-v2");
      (payload as { reply(plan: Promise<never>): void }).reply(new Promise(() => {}));
    },
  }, config.model, process.cwd(), controller.signal);
  controller.abort(new Error("Lookup cancelled"));
  await assert.rejects(pending, /Lookup cancelled/);
});

test("the startup deadline includes pending provider checks and respects retry opt-out", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  for (const retry of [true, false]) {
    let checks = 0;
    const ctx = { sessionManager: { getSessionId: () => "test" }, modelRegistry: {
      getProviderAuth: () => { checks++; return new Promise(() => {}); },
    } } as unknown as ExtensionContext;
    const manager = new Manager({ ...defaults, stalls: { ...defaultStalls, retry } }, () => {});
    manager.submit("worker", t.signal, (...args) => runChild({ emit() {} }, ctx, config, "test", process.cwd(), ...args));
    for (let i = 1; i <= (retry ? 2 : 1); i++) {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(checks, i);
      now += 60000;
      t.mock.timers.tick(60000);
    }
    const [result] = await manager.collect(true);
    assert.ok("error" in result && !result.cancelled);
    assert.match(result.error, /startup.*timed out after 60s/i);
    assert.equal(result.error.includes("on retry"), retry);
  }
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
    api: config.api, baseUrl: config.baseUrl, apiKey: "test", models: [{ id: "worker" }],
  } } }));
  await writeFile(extension, `
    import { spawn } from "node:child_process";
    export default function(pi) {
      if (process.env.PI_CONTEXT_ROLE || process.env.PI_CONTEXT_PRESET !== "Default") process.exit(9);
      pi.events.on("pi-context:active-v1", ({ reply }) => reply("fixture"));
      pi.on("session_start", () => {
        ${f.script}
        return new Promise(() => setInterval(() => {}, 1000));
      });
    }
  `);
  const ctx = {
    hasUI: false, modelRegistry: { getProviderAuth: async () => undefined }, sessionManager: { getSessionId: () => "test" },
  } as unknown as ExtensionContext;
  const events: Pick<ExtensionAPI["events"], "emit"> = {
    emit(channel, payload) {
      assert.equal(channel, "pi-context:launch-v2");
      const { reply, ...data } = payload as { reply(plan: Promise<{ fingerprint: string; extensions: string[] }>): void };
      assert.deepEqual(data, { preset: "Default", model: config.model, cwd: f.dir });
      reply(Promise.resolve({ fingerprint: "fixture", extensions: [extension] }));
    },
  };
  const manager = new Manager({ ...defaults, concurrency: 1 }, () => {});
  const controller = new AbortController();
  const first = manager.submit("worker", AbortSignal.any([controller.signal, t.signal]), (...args) =>
    runChild(events, ctx, config, "hold the slot", f.dir, ...args));
  const second = manager.submit("queued", t.signal, async () => "slot reused");
  const [parent, descendant] = await f.ready();
  assert.ok(running(parent));
  assert.equal(manager.tasks[1]?.state, "queued");
  controller.abort(new Error("worker cancelled"));
  assert.deepEqual(await manager.collect(true), [
    { taskId: first, error: "worker cancelled", cancelled: true, started: true },
    { taskId: second, value: "slot reused" },
  ]);
  await until(() => !running(parent) && !running(descendant), t.signal, 1500);
});
