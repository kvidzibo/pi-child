import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { assertRetry, complete, delegationFixture, messageText } from "./fixtures/delegation.ts";

for (const recover of [true, false]) {
  test(`startup watchdog ${recover ? "recovers" : "fails explicitly"} within one launch`, { timeout: 30000 }, async t => {
    const { agent, work, requests, provider, print } = await delegationFixture(t);
    await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: provider("models", "parent", "worker") } }));
    await writeFile(join(agent, "pi-child.json"), JSON.stringify({ model: "fixture/worker", thinking: "off", launches: 1,
      stalls: { startupWarn: 0, startupTimeout: 3 } }));
    await writeFile(join(agent, "extensions", "hang.ts"), `
      import { appendFileSync, existsSync } from "node:fs";
      export default function(pi) {
        if (!process.env.PI_SUBAGENT_DEPTH) return;
        pi.on("${recover ? "before_agent_start" : "session_start"}", () => {
          const retry = existsSync("attempts");
          appendFileSync("attempts", "x");
          if (!retry || !${recover}) return new Promise(resolve => setTimeout(resolve, 15000));
        });
      }
    `);
    const sessions = join(work, "sessions");
    const { stderr } = await print(["--session-dir", sessions, "--no-approve", "-p", "delegate"]);
    const result = messageText(requests.filter(r => r.model === "parent").at(-1)!.messages.at(-1).content);
    assert.equal(await readFile(join(work, "attempts"), "utf8"), "xx", result + stderr);
    await assertRetry(agent, sessions, requests.filter(r => r.model === "parent"), "startup", 3000);
    assert.equal(requests.filter(r => r.model === "worker").length, recover ? 1 : 0);
    assert.match(result, recover ? /Child #1 completed:.*worker answer/s : /Child #1 failed:.*startup on retry timed out after 3s/s);
  });
}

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
