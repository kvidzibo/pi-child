import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { complete, delegationFixture, messageText } from "./fixtures/delegation.ts";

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
