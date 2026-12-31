import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { assertRetry, delegationFixture, messageText } from "./fixtures/delegation.ts";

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
