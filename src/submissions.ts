import { AsyncLocalStorage } from "node:async_hooks";
import { AgentSession, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

// Pi 1.10/1.11 delegate this synchronous API call to the owning session.
// Capture just that receiver, never install long-lived hooks on the SDK
// prototype. Transcript IDs can be shared by independent live sessions.
export function activeTools(pi: ExtensionAPI, ctx: ExtensionContext) {
  const proto = AgentSession.prototype;
  const original = proto.getActiveToolNames;
  let session: AgentSession | undefined;
  try {
    proto.getActiveToolNames = function () {
      if (this.sessionManager === ctx.sessionManager) session = this;
      return original.call(this);
    };
    const active = pi.getActiveTools();
    return { active, session };
  } finally {
    proto.getActiveToolNames = original;
  }
}

interface Submission {
  finished?: (queued: boolean) => void;
  queued?: () => void;
}

type Images = Parameters<AgentSession["followUp"]>[1];
type Options = Parameters<AgentSession["prompt"]>[1];

export interface QueuedInput {
  text: string;
  user: boolean;
  lane: "steer" | "followUp" | "unknown";
  head?: "alone" | "confirmed";
  carried?: boolean;
}

export class InputState {
  readonly inFlight = new Set<QueuedInput>();
  readonly idleInputs: QueuedInput[] = [];
  readonly queuedInputs: QueuedInput[] = [];
  uncertain?: { remaining: number; members: WeakSet<QueuedInput> };
  readonly prepared = new WeakMap<NonNullable<Images>, { images: Images; submission: Submission }>();
  observing = false;
}

// Reload replaces the extension (and possibly this module), not the live
// AgentSession or its pending SDK calls. Hand off data, never runner hooks.
const handoff = Symbol.for("@kvidzibo/pi-child/submissions-v1");

// Pi's public input event omits the requested lane while idle. These are
// the Pi 1.10/1.11 boundaries used even by methods bound before startup.
interface Preflight {
  [handoff]?: InputState;
  _preparePrompt(text: string, options: Options): Promise<{ images: Images } | undefined>;
  _queuePrompt(text: string, images: Images, options: Options): Promise<void>;
  _startRun(trigger: { messageType: string; images?: Images }, onStarted?: () => void): Promise<void>;
  _queueUserInput(text: string, images: Images, lane: string, source: string): ReturnType<AgentSession["followUp"]>;
}

export function observeSubmissions(session: AgentSession, onDispose: () => void) {
  const host = session as unknown as Preflight;
  const { _preparePrompt: prepare, _queuePrompt: enqueue, _startRun: start, _queueUserInput: queue } = host;
  if (![prepare, enqueue, start, queue].every(method => typeof method === "function")) return;
  const current = new AsyncLocalStorage<Submission>();
  const runner = session.extensionRunner;
  const { invalidate } = runner;
  const inputs = host[handoff] ?? new InputState();
  delete host[handoff];
  inputs.observing = true;
  let automatedStart = false;

  // Pi passes the prepared images reference to exactly one dispatch path
  // after auth. Use a private copy as an identity token, restoring the exact
  // original before any queue, hook or run sees it. Rejected preflights
  // reach neither path and cannot leave a pending start behind.
  const { prepared } = inputs;
  const observePrompt: Preflight["_preparePrompt"] = (text, options) => {
    const send = () => prepare.call(host, text, options);
    if (options?.source !== "extension") return current.exit(send);
    const submission: Submission = {};
    const result = current.run(submission, send);
    // Return Pi's original promise: an extra await can reorder submissions.
    void result.then(prompt => {
      if (prompt) {
        const { images } = prompt;
        const token = images?.slice() ?? [];
        prepared.set(token, { images, submission });
        // Only expose the token when a dispatch observer can unwrap it,
        // including a replacement installed during the auth await.
        Object.defineProperty(prompt, "images", { get: () => inputs.observing ? token : images, configurable: true });
      }
      submission.finished?.(false);
    }, () => submission.finished?.(false));
    return result;
  };
  const observeEnqueue: Preflight["_queuePrompt"] = (text, images, options) => {
    const token = images && prepared.get(images);
    if (token && options?.streamingBehavior) token.submission.queued?.();
    return enqueue.call(host, text, token ? token.images : images, options);
  };
  const observeStart: Preflight["_startRun"] = (trigger, onStarted) => {
    const token = trigger.images && prepared.get(trigger.images);
    automatedStart = !!token;
    if (token) trigger.images = token.images;
    return start.call(host, trigger, onStarted);
  };
  const observeQueue: Preflight["_queueUserInput"] = (...args) => {
    const send = () => queue.apply(host, args);
    if (args[3] !== "extension") return current.exit(send);
    const submission: Submission = {};
    const result = current.run(submission, send);
    void result.then(value => submission.finished?.(value === "queued"), () => submission.finished?.(false));
    return result;
  };
  function stop(reload = false) {
    inputs.observing = false;
    if (reload) host[handoff] = inputs;
    if (host._preparePrompt === observePrompt) host._preparePrompt = prepare;
    if (host._queuePrompt === observeEnqueue) host._queuePrompt = enqueue;
    if (host._startRun === observeStart) host._startRun = start;
    if (host._queueUserInput === observeQueue) host._queueUserInput = queue;
    if (runner.invalidate === onInvalidate) runner.invalidate = invalidate;
    current.disable();
  }
  // SDK dispose() always invalidates this runner, even if it was bound
  // before extensions loaded and no session_shutdown event was emitted.
  function onInvalidate(message?: string) {
    stop();
    onDispose();
    invalidate.call(runner, message);
  }
  host._preparePrompt = observePrompt;
  host._queuePrompt = observeEnqueue;
  host._startRun = observeStart;
  host._queueUserInput = observeQueue;
  runner.invalidate = onInvalidate;
  return { inputs, current: () => current.getStore(), automatedStart: () => automatedStart, stop };
}
