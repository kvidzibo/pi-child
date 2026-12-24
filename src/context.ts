import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type Events = Pick<ExtensionAPI["events"], "emit">;
export const role = "pi-child";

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

export function presets(events: Events) {
  return request<string[]>(events, "pi-context:presets-v1", {});
}

export function legacyPreset(events: Events) {
  return request<string>(events, "pi-context:assignment-v1", { role, edit: false });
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

export async function launchPlan(events: Events, model: string, cwd: string, signal: AbortSignal, selected?: string) {
  let preset = selected;
  if (preset === undefined) {
    const legacy = legacyPreset(events);
    preset = legacy ? await untilAborted(legacy, signal) : "Default";
  }
  if (typeof preset !== "string" || !preset.trim()) throw new Error("Invalid Pi Context preset.");
  signal.throwIfAborted();
  const named = request<Plan | undefined>(events, "pi-context:launch-v2", { preset, model, cwd });
  // Only an unmigrated configuration may still use the role-based launcher.
  const fallback = !named && selected === undefined
    ? request<Plan | undefined>(events, "pi-context:launch-v1", { role, model, cwd })
    : undefined;
  const pending = named ?? fallback;
  const plan = pending && await untilAborted(pending, signal);
  if (plan === undefined) {
    if (preset !== "Default") {
      throw new Error(`Cannot load Pi Context preset "${preset}". Check /pi-child and Pi Context 0.36.0+.`);
    }
    return;
  }
  if (typeof plan?.fingerprint !== "string" || !plan.fingerprint) throw new Error("Missing Pi Context preset fingerprint.");
  return { fingerprint: plan.fingerprint, extensions: plan.extensions, preset: named ? preset : undefined };
}
