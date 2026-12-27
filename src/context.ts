import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type Events = Pick<ExtensionAPI["events"], "emit">;

export function registerSources(events: ExtensionAPI["events"], path: string,
  messages: Record<string, string>, sections: Record<string, string>) {
  events.on("context:sources-v1", data => {
    const { reply } = data as { reply(value: object): void };
    reply({ id: "pi-child", name: "pi-child", path, messages: { ...messages }, sections: { ...sections } });
  });
}

// Pi's event bus is synchronous. No reply means the channel isn't supported;
// a rejected reply is a real failure, never permission to launch unfiltered.
function request<T>(events: Events, channel: string, data: object) {
  const replies: Promise<T>[] = [];
  events.emit(channel, { ...data, reply(result: Promise<T>) { replies.push(Promise.resolve(result)); } });
  if (replies.length > 1) {
    // Observe every rejection without waiting for slow responders.
    void Promise.allSettled(replies);
    return Promise.reject(new Error(`Multiple Pi Context replies on ${channel}.`));
  }
  return replies.at(0);
}

export async function presets(events: Events, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const pending = request<string[]>(events, "pi-context:presets-v1", {});
  if (!pending) return;
  // Discovery is optional. A stalled responder must not lock out settings or repair.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("Preset discovery timed out.")), 500);
  try {
    return await untilAborted(pending, signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal);
  } finally {
    clearTimeout(timer);
  }
}

interface Plan {
  fingerprint: string;
  extensions?: string[];
  ruleIds?: string[];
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

export async function launchPlan(events: Events, model: string, cwd: string, signal: AbortSignal, preset = "Default") {
  signal.throwIfAborted();
  const pending = request<Plan | undefined>(events, "pi-context:launch-v2", { preset, model, cwd });
  const plan = pending && await untilAborted(pending, signal);
  if (plan === undefined) {
    if (preset !== "Default") {
      throw new Error(`Cannot load Pi Context preset "${preset}". Check /pi-child and Pi Context 0.36.0+.`);
    }
    return;
  }
  if (typeof plan?.fingerprint !== "string" || !plan.fingerprint) throw new Error("Missing Pi Context preset fingerprint.");
  return { fingerprint: plan.fingerprint, extensions: plan.extensions, preset,
    ...(Array.isArray(plan.ruleIds) && { ruleIds: plan.ruleIds }) };
}
