import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export type Events = Pick<ExtensionAPI["events"], "emit">;
export const role = "pi-child";

// Pi's event bus is synchronous. No reply means Pi Context isn't loaded;
// a rejected reply is a real failure, never permission to launch unfiltered.
function request<T>(events: Events, channel: string, data: object) {
  const replies: Promise<T>[] = [];
  events.emit(channel, { role, ...data, reply(result: Promise<T>) { replies.push(result); } });
  if (replies.length > 1) {
    // Observe every rejection without waiting for slow responders.
    void Promise.allSettled(replies);
    return Promise.reject(new Error(`Multiple Pi Context replies on ${channel}.`));
  }
  return replies.at(0);
}

export function assignment(events: Events, ctx: ExtensionCommandContext, edit: boolean) {
  return request<string>(events, "pi-context:assignment-v1", { ctx, edit });
}

interface Plan {
  fingerprint: string;
  extensions?: string[];
}

// Slow provider and preset lookups must not hold the worker slot after cancellation.
export async function untilAborted<T>(pending: Promise<T>, signal: AbortSignal) {
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) abort();
    return await Promise.race([pending, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function launchPlan(events: Events, model: string, cwd: string, signal: AbortSignal) {
  const pending = request<Plan | undefined>(events, "pi-context:launch-v1", { model, cwd });
  if (!pending) return;
  const plan = await untilAborted(pending, signal);
  if (plan !== undefined && !plan?.fingerprint) throw new Error("Missing Pi Context preset fingerprint.");
  return plan;
}
