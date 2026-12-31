import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  cli, complete, delegationFixture, freezeCall, freezeTool, messageText, shellCall, waitForFile,
} from "./fixtures/delegation.ts";

for (const phase of ["model", "tool", "blocking tool", "shell", "shell and blocking tool", "shell and exiting tool"]) {
  test(`killing the parent during a worker ${phase} call stops the whole worker group`,
      { timeout: 20000, skip: process.platform === "win32" || phase.startsWith("shell") && process.platform !== "linux" }, async t => {
    const busy = Promise.withResolvers<void>();
    const { agent, parent, work, requests, provider } = await delegationFixture(t, (res, model, messages) => {
      if (model !== "worker") return false;
      if (phase.startsWith("shell")) {
        complete(res, model, "", phase === "shell" ? [shellCall] : [shellCall, freezeCall]);
      } else if (phase !== "model" && messages.at(-1).role !== "tool") {
        complete(res, model, "", [{ id: "slow", index: 0, type: "function", function: {
          name: phase === "tool" ? "bash" : "read", arguments: JSON.stringify(phase !== "tool" ? {} : { command: "echo $$ > tool; while :; do sleep 0.1; date >> edits; done" }) } }]);
      } else busy.resolve(); // Never answer.
      return true;
    });
    await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: provider("models", "parent", "worker") } }));
    await writeFile(join(agent, "pi-child.json"), JSON.stringify({ model: "fixture/worker", thinking: "off" }));
    await writeFile(join(agent, "extensions", "worker.ts"), phase === "shell" || phase === "shell and blocking tool" ? freezeTool
      // TERM ends the helper, and the tool exits before Pi can handle its own TERM.
      : phase === "shell and exiting tool" ? 'import { execFileSync } from "node:child_process";' +
        freezeTool.replace(/Atomics\.wait.*/, 'try { execFileSync("sleep", ["30"]); } catch { process.exit(1); }') : `
      import { execFileSync, spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      export default function(pi) {
        if (!process.env.PI_SUBAGENT_DEPTH) return;
        // Blocks the worker's event loop on a helper that ignores TERM.
        pi.registerTool({ name: "read", label: "Block", description: "Block", parameters: { type: "object", properties: {} },
          execute() {
            execFileSync(process.execPath, ["-e", \`process.on("SIGTERM", () => {}); const fs = require("node:fs");
              fs.writeFileSync("tool", String(process.pid)); setInterval(() => fs.appendFileSync("edits", "x"), 50)\`]);
          } });
        const helper = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
        helper.unref();
        writeFileSync("pids", process.pid + " " + helper.pid);
        if (${phase === "model"}) {
          process.env.PI_CHILD_DEADLINE_MS = "0";
          // A stuck shutdown gets no more time than the deadline allows.
          pi.on("session_shutdown", () => {
            writeFileSync("stopping", "");
            return new Promise(() => {});
          });
        }
      }
    `);
    const host = spawn(process.execPath, [cli, "--no-session", "--no-approve", "-p", "delegate"], { cwd: parent, stdio: "ignore",
      env: { PATH: process.env.PATH, HOME: parent, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" } });
    const pids: number[] = [];
    t.after(() => {
      host.kill("SIGKILL");
      for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch { /* already stopped */ }
    });
    if (phase === "model") await busy.promise;
    else while (!await readFile(join(work, "edits"), "utf8").catch(() => "")) await delay(20, undefined, { signal: t.signal });
    pids.push(...(await readFile(join(work, "pids"), "utf8")).split(" ").map(Number));
    if (phase !== "model") pids.push(Number(await waitForFile(join(work, "tool"), t.signal)));
    if (phase.startsWith("shell")) {
      if (phase !== "shell") await waitForFile(join(work, "frozen"), t.signal);
      pids.push(Number(await waitForFile(join(work, "leaf"), t.signal)));
    }
    const count = requests.length;
    host.kill("SIGKILL");
    const killed = performance.now();
    // An orphan can stay a zombie in CI containers.
    const alive = (pid: number) => promisify(execFile)("ps", ["-o", "stat=", "-p", String(pid)])
      .then(({ stdout }) => !stdout.trim().startsWith("Z"), () => false);
    while ((await Promise.all(pids.map(alive))).some(Boolean)) {
      assert.ok(performance.now() - killed < (phase === "model" ? 1500 : 4000), "worker group outlived its parent");
      await delay(20);
    }
    pids.length = 0; // Their PIDs can be reused before teardown.
    if (phase === "model") await readFile(join(work, "stopping"));
    assert.equal(requests.length, count, "no request after the parent died");
  });
}

for (const scenario of ["missing", "delayed", "no tools", "disconnect"]) {
  test(`startup acknowledgement: ${scenario}`, { timeout: 20000 }, async t => {
    let workers = 0;
    const tools = scenario === "missing" || scenario === "delayed";
    const { agent, parent, work, requests, provider, print } = await delegationFixture(t, (res, model) => {
      if (model !== "worker" || ++workers !== 1 || !tools) return false;
      complete(res, model, "", ["a", "b"].map((id, index) => ({
        id, index, type: "function", function: {
          name: "bash", arguments: JSON.stringify({ command: "printf x >> " + id }),
        },
      })));
      return true;
    });
    await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: provider("models", "parent", "worker") } }));
    await writeFile(join(agent, "pi-child.json"), JSON.stringify({ model: "fixture/worker", thinking: "off" }));
    await writeFile(join(agent, "extensions", "ack.ts"), `
      import { ChildProcess } from "node:child_process";
      import { appendFileSync } from "node:fs";
      export default function() {
        if (process.env.PI_SUBAGENT_DEPTH) return;
        const spawn = ChildProcess.prototype.spawn;
        ChildProcess.prototype.spawn = function(options) {
          const result = spawn.call(this, options);
          const send = this.send;
          if (send) this.send = (message, ...args) => {
            if (message !== "pi-child-started") return send.call(this, message, ...args);
            appendFileSync("ack", "x");
            if (${scenario === "disconnect"}) {
              args.at(-1)(new Error("EPIPE"));
              return false;
            }
            // A legacy parent accepts activity but stays connected without acknowledging it.
            // Release a regressed worker after 10s so the test fails without orphaning it.
            const release = setTimeout(() => send.call(this, message, ...args), ${scenario === "delayed" ? 500 : 10000});
            this.once("exit", () => clearTimeout(release));
            return true;
          };
          return result;
        };
      }
    `);
    await print(["--no-approve", "-p", "delegate"]);
    const result = messageText(requests.at(-1)!.messages.at(-1).content);
    assert.equal(await readFile(join(parent, "ack"), "utf8"), "x", result);
    if (scenario === "missing") {
      assert.match(result, /Child #1 failed:.*startup acknowledgement.*\/reload/is);
      assert.deepEqual(await readdir(work), []);
    } else {
      assert.match(result, /Child #1 completed:.*worker answer/s);
      if (tools) {
        for (const id of ["a", "b"]) assert.equal(await readFile(join(work, id), "utf8"), "x");
      }
    }
    assert.equal(workers, scenario === "delayed" ? 2 : 1, result);
  });
}
