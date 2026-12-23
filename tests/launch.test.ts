import assert from "node:assert/strict";
import test from "node:test";
import { launchOptions } from "../src/launch.ts";
import { defaults } from "../src/config.ts";

function command(code: string, signal = new AbortController().signal) {
  return launchOptions({ ...defaults, model: "fixture/worker", thinking: "high",
    launchArgsCommand: [process.execPath, "-e", code] }, process.cwd(), signal);
}

test("launch command rejects malformed or conflicting output", async () => {
  await assert.rejects(command('console.log("not JSON")'), /JSON/);
  for (const plan of [null, {}, { argv: [] }, { args: [1] }, { args: ["--"] }, { args: ["-e"] },
    { args: ["--model", "other"] }, { args: ["--mode=json"] }, { args: ["@secret"] },
    { args: ["prompt"] }, { args: ["-r"] }, { env: { PI_SUBAGENT_DEPTH: "0" } },
    { env: { "INVALID=KEY": "x" } }, { env: { ROLE: 1 } }]) {
    await assert.rejects(command("console.log(JSON.stringify(" + JSON.stringify(plan) + "))"), /launch/i);
  }
});

test("launch command accepts extension flags and can be cancelled", async () => {
  const args = ["--my-role", "review", "--no-skills"];
  assert.deepEqual(await command("console.log(JSON.stringify({args:" + JSON.stringify(args) + "}))"),
    { args, env: {}, filtered: false });
  const controller = new AbortController();
  const pending = command("setInterval(() => {}, 1000)", controller.signal);
  controller.abort(new Error("Worker cancelled"));
  await assert.rejects(pending, /Worker cancelled/);
});
