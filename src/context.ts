import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export type Events = Pick<ExtensionAPI["events"], "emit">;
export const role = "pi-child";

// Pi's event bus is synchronous. No reply means Pi Context isn't loaded;
// a rejected reply is a real failure, never permission to launch unfiltered.
function request<T>(events: Events, channel: string, data: object) {
  let pending: Promise<T> | undefined;
  events.emit(channel, { role, ...data, reply(result: Promise<T>) { pending = result; } });
  return pending;
}

export function assignment(events: Events, ctx: ExtensionCommandContext, edit: boolean) {
  return request<string>(events, "pi-context:assignment-v1", { ctx, edit });
}

interface Plan {
  fingerprint: string;
  extensions?: string[];
}

export async function launchPlan(events: Events, model: string, cwd: string, signal: AbortSignal) {
  const pending = request<Plan | undefined>(events, "pi-context:launch-v1", { model, cwd });
  if (!pending) return;
  // A slow catalog lookup must not hold the worker slot after cancellation.
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const plan = await Promise.race([pending, cancelled.promise]);
    if (plan !== undefined && !plan?.fingerprint) throw new Error("Missing Pi Context preset fingerprint.");
    return plan;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
