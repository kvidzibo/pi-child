import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { onExit } from "signal-exit";

export type Command = { op: "run"; task: string; cwd?: string; role?: string } |
  { op: "wait" } | { op: "report"; id: number } | { op: "cancel"; id: number };

export const usage = "run [--cwd DIR] [--role NAME] TASK | wait | cancel ID | report ID";

function parse(argv: unknown): Command {
  const invalid = new Error("Usage: pi-child " + usage);
  if (!Array.isArray(argv) || !argv.every(arg => typeof arg === "string" && !arg.includes("\0"))) throw invalid;
  const [op, ...args] = argv;
  if (op === "wait" && !args.length) return { op };
  if ((op === "report" || op === "cancel") && args.length === 1 && /^[1-9]\d*$/.test(args[0]) && Number.isSafeInteger(+args[0])) {
    return { op, id: +args[0] };
  }
  if (op !== "run") throw invalid;
  let cwd: string | undefined, role: string | undefined;
  while (args[0]?.startsWith("-")) {
    const option = args.shift();
    if (option === "--") break;
    if (option === "--cwd" && cwd === undefined && args[0] && !args[0].startsWith("--")) cwd = args.shift();
    else if (option === "--role" && role === undefined && args[0] && !args[0].startsWith("-")) role = args.shift();
    else throw invalid;
  }
  if (args.length !== 1 || !args[0].trim()) throw invalid;
  return { op, cwd, ...(role && { role }), task: args[0] };
}

// One request per connection. A shell timeout releases its wait, never the
// running child, whose lifetime belongs to the parent agent instead.
//
// The prompt only names this packaged script, so it stays identical across
// reloads and resumes. Shell commands inherit the private address instead.
export const cliFile = fileURLToPath(new URL("./pi-child.cjs", import.meta.url));

export async function openCli(sessionId: string, execute: (command: Command, signal: AbortSignal) => Promise<string>) {
  const windows = process.platform === "win32";
  const base = resolve(tmpdir());
  // Unix socket paths are limited to 103 bytes on macOS. Use a short root
  // when the configured temp directory is too long for the private socket.
  const root = !windows && Buffer.byteLength(base) > 80 ? "/tmp" : base;
  const dir = mkdtempSync(join(root, windows ? `pi-child-${randomUUID()}-` : "pi-child-"));
  const variable = "PI_CHILD_CLI_" + Buffer.from(sessionId).toString("hex");
  const address = windows ? "\\\\.\\pipe\\" + basename(dir) : join(dir, "ipc");
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    const client = new AbortController();
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      sockets.delete(socket);
      client.abort();
    });
    socket.setTimeout(5000, () => socket.destroy());
    socket.setEncoding("utf8");
    let line = "";
    socket.on("data", async function request(chunk) {
      line += chunk;
      if (line.length > 1024 * 1024) return socket.destroy();
      if (!line.includes("\n")) return;
      socket.off("data", request);
      socket.setTimeout(0);
      try {
        const result = await execute(parse(JSON.parse(line)), client.signal);
        socket.end("+" + result);
      } catch (error) {
        socket.end("-" + (error instanceof Error ? error.message : String(error)));
      }
    });
  });
  const untrack = onExit(close);
  function close() {
    untrack();
    if (process.env[variable] === address) delete process.env[variable];
    server.close();
    for (const socket of sockets) socket.destroy();
    // A busy temp file must not prevent cancellation of the parent's workers.
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  try {
    server.listen(address);
    await once(server, "listening");
    server.unref();
    process.env[variable] = address;
    return { address, close };
  } catch (error) {
    close();
    throw error;
  }
}
