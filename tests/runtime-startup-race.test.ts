import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { complete, delegationFixture, messageText } from "./fixtures/delegation.ts";

// Race the parent watchdog against the first-tool deadline in both orders.
for (const startupTimeout of [3, 60]) {
  test(`lost startup reports cannot allow a stale write (watchdog ${startupTimeout}s)`, { timeout: 20000 },
    t => lostStartupReports(t, startupTimeout));
}

async function lostStartupReports(t: TestContext, startupTimeout: number) {
  let workers = 0;
  const { agent, work, requests, provider, print } = await delegationFixture(t, (res, model) => {
    if (model !== "worker" || ++workers !== 1) return false;
    complete(res, model, "", [{ id: "write", index: 0, type: "function", function: {
      name: "bash", arguments: JSON.stringify({ command: "touch unexpected" }),
    } }]);
    return true;
  });
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: provider("models", "parent", "worker") } }));
  await writeFile(join(agent, "pi-child.json"), JSON.stringify({ model: "fixture/worker", thinking: "off",
    stalls: { startupWarn: 0, startupTimeout } }));
  await writeFile(join(agent, "extensions", "lost.ts"), `
    import { appendFileSync, existsSync } from "node:fs";
    export default function(pi) {
      if (!process.env.PI_SUBAGENT_DEPTH) return;
      pi.on("before_agent_start", () => {
        const retry = existsSync("attempts");
        appendFileSync("attempts", "x");
        if (!retry) {
          // The guard is installed but the parent never sees the first turn.
          process.send = () => true;
        }
      });
    }
  `);
  await print(["--no-approve", "-p", "delegate"]);
  assert.equal(workers, 2);
  assert.equal(await readFile(join(work, "attempts"), "utf8"), "xx");
  assert.ok(!(await readdir(work)).includes("unexpected"));
  assert.match(messageText(requests.at(-1)!.messages.at(-1).content), /Child #1 completed:.*worker answer/s);
}
