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

export interface Submission {
  finished?: (canQueue: boolean) => void;
}

// The public input event omits the requested lane while idle. These are
// the two Pi 1.10/1.11 preflight boundaries used even by SDK methods bound
// before extension loading. Keep the dependency on Pi internals here.
interface Preflight {
  _preparePrompt(...args: Parameters<AgentSession["prompt"]>): Promise<unknown>;
  _queueUserInput(text: string, images: Parameters<AgentSession["followUp"]>[1],
    lane: "steer" | "followUp", source: string): ReturnType<AgentSession["followUp"]>;
}

export function observeSubmissions(session: AgentSession) {
  const host = session as unknown as Preflight;
  const { _preparePrompt: prepare, _queueUserInput: queue } = host;
  if (typeof prepare !== "function" || typeof queue !== "function") return;
  const current = new AsyncLocalStorage<Submission>();
  let possibleIdleStart = false;

  function observe<T>(send: () => Promise<T>, disposition: (result: T) => boolean) {
    const submission: Submission = {};
    const result = current.run(submission, send);
    function finish(canQueue: boolean) {
      submission.finished?.(canQueue);
      submission.finished = undefined;
    }
    // Return Pi's original promise: an extra await can reorder submissions.
    void result.then(value => finish(disposition(value)), () => finish(false));
    return result;
  }

  const observePrompt: Preflight["_preparePrompt"] = (text, options) => {
    const send = () => prepare.call(host, text, options);
    if (options?.source !== "extension") return current.exit(send);
    return observe(send, prepared => {
      if (!prepared) return false;
      // Only a prompt can start a run. Without an explicit lane it will
      // be rejected, never queued, if Pi is streaming after the rewrite.
      if (!session.isStreaming) possibleIdleStart = true;
      return !!options.streamingBehavior;
    });
  };
  const observeQueue: Preflight["_queueUserInput"] = (...args) => {
    const send = () => queue.apply(host, args);
    return args[3] === "extension" ? observe(send, result => result === "queued") : current.exit(send);
  };
  host._preparePrompt = observePrompt;
  host._queueUserInput = observeQueue;
  return {
    current: () => current.getStore(),
    possibleIdleStart: () => possibleIdleStart,
    settled() { possibleIdleStart = false; },
    stop() {
      if (host._preparePrompt === observePrompt) host._preparePrompt = prepare;
      if (host._queueUserInput === observeQueue) host._queueUserInput = queue;
      current.disable();
    },
  };
}
