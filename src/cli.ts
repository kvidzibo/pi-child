import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { onExit } from "signal-exit";

export type Command = { op: "run"; task: string; standard: boolean; cwd?: string } |
  { op: "wait" } | { op: "cancel"; id: number };

export function usage(light: boolean) {
  return `run ${light ? "[--standard] " : ""}[--cwd DIR] TASK | wait | cancel ID`;
}

function parse(argv: unknown): Command {
  const invalid = new Error("Usage: pi-child " + usage(true));
  if (!Array.isArray(argv) || !argv.every(arg => typeof arg === "string" && !arg.includes("\0"))) throw invalid;
  const [op, ...args] = argv;
  if (op === "wait" && !args.length) return { op };
  if (op === "cancel" && args.length === 1 && /^[1-9]\d*$/.test(args[0]) && Number.isSafeInteger(+args[0])) {
    return { op, id: +args[0] };
  }
  if (op !== "run") throw invalid;
  let standard = false, cwd: string | undefined;
  while (args[0]?.startsWith("-")) {
    const option = args.shift();
    if (option === "--") break;
    if (option === "--standard" && !standard) standard = true;
    else if (option === "--cwd" && cwd === undefined && args[0] && !args[0].startsWith("--")) cwd = args.shift();
    else throw invalid;
  }
  if (args.length !== 1 || !args[0].trim()) throw invalid;
  return { op, standard, cwd, task: args[0] };
}

// One request per connection. A shell timeout releases its wait, never the
// running child, whose lifetime belongs to the parent agent instead.
export async function openCli(execute: (command: Command, signal: AbortSignal) => Promise<string>) {
  const windows = process.platform === "win32";
  const base = resolve(tmpdir());
  // Unix socket paths are limited to 103 bytes on macOS. Use a short root
  // when the configured temp directory is too long for the private socket.
  const root = !windows && Buffer.byteLength(base) > 80 ? "/tmp" : base;
  const dir = mkdtempSync(join(root, windows ? `pi-child-${randomUUID()}-` : "pi-child-"));
  const file = join(dir, "pi-child.cjs");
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
    server.close();
    for (const socket of sockets) socket.destroy();
    // A busy temp file must not prevent cancellation of the parent's workers.
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  try {
    copyFileSync(new URL("./pi-child.cjs", import.meta.url), file);
    server.listen(address);
    await once(server, "listening");
    server.unref();
    return { file, close };
  } catch (error) {
    close();
    throw error;
  }
}
