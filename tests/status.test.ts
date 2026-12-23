import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Manager } from "../src/manager.ts";
import { footer } from "../src/status.ts";

test("the idle Comet appears immediately, survives request resets and clears on disable", async () => {
  let status: string | undefined;
  const ui = {
    theme: { bold: (s: string) => s, fg: (_color: string, s: string) => s },
    setStatus(_key: string, value?: string) { status = value; },
  } as ExtensionUIContext;
  const manager = new Manager({ concurrency: 3, launches: 8, timeoutMinutes: 10 }, () => bar.paint());
  const bar = footer(ui, manager);
  assert.equal(status, "∴");
  manager.submit("check", undefined, async () => {});
  await manager.collect(true);
  assert.match(status, /^∴\s+✔ 1$/);
  manager.newRequest();
  assert.equal(status, "∴");
  bar.clear();
  assert.equal(status, undefined);
});
