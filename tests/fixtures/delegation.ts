import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export function messageText(content: any): string {
  return typeof content === "string" ? content : (content ?? []).map((part: any) => part.text ?? "").join("\n");
}

export function autoResults(request: any) {
  return request.messages.filter((m: any) => m.role === "user" && /Child #\d+ completed:/.test(messageText(m.content)));
}

export function parentGuidance(request: { messages: any[] }) {
  return messageText(request.messages.findLast(m => m.role === "system")?.content);
}

export function childCommand(messages: any[], ...commands: string[]) {
  const guide = parentGuidance({ messages });
  const prefix = guide.match(/node '(?:[^'\n]|'\\'')+\/pi-child\.cjs'(?= run \[--cwd DIR\] \[--role NAME\] TASK \| wait \| cancel ID)/)?.[0];
  assert.ok(prefix, "missing session CLI in latest system guidance");
  return commands.map(command => `${prefix} ${command}`).join("; ");
}

export function bashCall(messages: any[], id: string, ...commands: string[]) {
  return { id, index: 0, type: "function", function: {
    name: "bash", arguments: JSON.stringify({ command: childCommand(messages, ...commands) }),
  } };
}

export function executionSeconds(request: { messages: any[] }) {
  const system = request.messages.filter(m => m.role === "system").map(m => messageText(m.content)).join("\n");
  const match = system.match(/Execution budget: (\d+)s left at start/);
  assert.ok(match, system);
  return Number(match[1]);
}

export const cli = fileURLToPath(new URL("../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", import.meta.url));

export function stream(res: ServerResponse, model: string) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  return function send(delta: object, finish_reason: string | null = null) {
    const chunk = { id: "test", model, object: "chat.completion.chunk", created: 123,
      choices: [{ index: 0, delta, finish_reason }] };
    res.write("data: " + JSON.stringify(chunk) + "\n\n");
  };
}

export const workerRates = { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 };
export const toolCost = 2e-6 * 4000 + 8e-6 * 206;
export const answerCost = 2e-6 * 5000 + 8e-6 * 206;

export function complete(res: ServerResponse, model: string, answer: string, calls: object[]) {
  const send = stream(res, model);
  send({ role: "assistant", ...(calls.length ? { tool_calls: calls } : { content: answer }) });
  send({}, calls.length ? "tool_calls" : "stop");
  if (model === "worker") {
    const prompt = calls.length ? 4000 : 5000;
    const usage = { prompt_tokens: prompt, completion_tokens: 206, total_tokens: prompt + 206 };
    res.write("data: " + JSON.stringify({ choices: [], usage }) + "\n\n");
  }
  res.end("data: [DONE]\n\n");
}

export async function delegationFixture(t: TestContext, respond?: (res: ServerResponse, model: string, messages: any[]) => boolean) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-child-delegation-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const parent = join(dir, "parent");
  const work = join(dir, "work");
  const agent = join(parent, "agent");
  await mkdir(work);
  await mkdir(join(agent, "extensions"), { recursive: true });
  await symlink(fileURLToPath(new URL("../../", import.meta.url)), join(agent, "extensions", "pi-child"), "junction");
  const requests: { path: string | undefined; model: string; messages: any[]; tools: any[] }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { model, messages, tools } = JSON.parse(body);
    requests.push({ path: req.url, model, messages, tools });
    if (respond?.(res, model, messages)) return;
    const calls = model === "parent" && messageText(messages.at(-1).content) === "delegate"
      ? [bashCall(messages, "call_child", `run --cwd '${work.replaceAll("'", "'\\''")}' 'run the check'`)] : [];
    complete(res, model, model + " answer", calls);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  function provider(path: string, ...models: string[]) {
    return { api: "openai-completions", baseUrl: `http://127.0.0.1:${port}/${path}`, apiKey: "test",
      models: models.map(id => ({
        id, name: id, reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 8192,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })) };
  }
  await writeFile(join(agent, "settings.json"), JSON.stringify({
    defaultProvider: "fixture", defaultModel: "parent", retry: { enabled: false },
  }));
  function print(args: string[], cwd = parent, agentDir = agent) {
    const result = promisify(execFile)(process.execPath, [cli, ...(args.includes("--session-dir") ? [] : ["--no-session"]), ...args], {
      cwd, signal: t.signal, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" },
    });
    result.child.stdin?.end();
    return result;
  }
  return { agent, parent, work, requests, provider, print };
}

export const bookkeeping = `
  pi.on("agent_settled", () => {
    pi.sendMessage({ customType: "pinote-context", display: false, content: "private bookkeeping" }, { triggerTurn: false });
  });
`;

// A background job and a command wrapped in timeout. Each leads its own process group and keeps writing.
const writer = "while :; do echo x >> edits; sleep 0.02; done";
export const shellCall = { id: "shell", index: 0, type: "function", function: { name: "bash", arguments: JSON.stringify({
  command: `setsid sh -c 'echo $$ > leaf; ${writer}' & timeout 15 sh -c 'echo $PPID > tool; ${writer}'; echo done` }) } };
export const clearedCall = { ...shellCall, function: { name: "bash", arguments: JSON.stringify({
  command: `exec env -i PATH="$PATH" sh -c 'echo $$ > tool; echo $$ > leaf; ${writer}'` }) } };
export const freezeCall = { id: "freeze", index: 1, type: "function", function: { name: "read", arguments: "{}" } };
export const freezeTool = `
  import { existsSync, writeFileSync } from "node:fs";
  export default function(pi) {
    if (!process.env.PI_SUBAGENT_DEPTH) return;
    writeFileSync("pids", String(process.pid));
    // Blocks the worker's event loop once the shell is running.
    pi.registerTool({ name: "read", label: "Freeze", description: "Freeze", parameters: { type: "object", properties: {} },
      async execute() {
        while (!existsSync("leaf")) await new Promise(resolve => setTimeout(resolve, 10));
        writeFileSync("frozen", "yes");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      } });
  }
`;

export async function waitForFile(path: string, signal: AbortSignal) {
  while (true) {
    const text = await readFile(path, "utf8").catch(() => "");
    if (text) return text; // The shell creates its files before writing them.
    await delay(10, undefined, { signal });
  }
}

export async function directWorker(t: TestContext, respond?: Parameters<typeof delegationFixture>[1]) {
  const { agent, work, requests, provider } = await delegationFixture(t, respond);
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(() => {
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgent;
  });
  const route = provider("models", "worker");
  route.models[0].cost = workerRates;
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: route } }));
  const ctx = { hasUI: false, sessionManager: { getSessionId: () => "controls" },
    modelRegistry: { getProviderAuth: async () => undefined } } as unknown as ExtensionContext;
  const config = { model: "fixture/worker", provider: "fixture", requiresProvider: false,
    api: route.api, baseUrl: route.baseUrl, thinking: "off" };
  return { agent, work, requests, ctx, config };
}

// Retry details belong in the saved parent session, never in the model's input.
export async function assertRetry(agent: string, sessions: string, parentRequests: unknown[], cause: string, minMs: number) {
  const [file] = await readdir(sessions);
  const entries = (await readFile(join(sessions, file), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const reports = entries.flatMap(entry => entry.type === "custom_message" ? [entry.details] : entry.message?.details?.piChild ?? []);
  const { retry, sessionId } = reports.find(details => details?.retry) ?? assert.fail("no retry details in the parent session");
  assert.equal(retry.cause, cause);
  assert.ok(retry.elapsedMs >= minMs && retry.elapsedMs < 30_000, String(retry.elapsedMs));
  assert.match(retry.firstSessionId, /^[0-9a-f-]{36}$/);
  assert.notEqual(retry.firstSessionId, sessionId);
  assert.ok(!JSON.stringify(parentRequests).includes(retry.firstSessionId));
  if (cause === "model") {
    const transcripts = await readdir(join(agent, "pi-child", "sessions", entries[0].id));
    assert.ok(transcripts.some(name => name.endsWith(`_${retry.firstSessionId}.jsonl`)), "the first transcript is traceable");
  }
}
