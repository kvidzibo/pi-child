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
  finished?: (queued: boolean) => void;
}

// Pi exposes the source before async input hooks but not at delivery. Observe
// the whole hook chain, including callers that bound steer/followUp before
// extensions loaded. A prompt can additionally wait for auth or start idle.
export function observeSubmissions(session: AgentSession) {
  const current = new AsyncLocalStorage<Submission | "user">();
  const { prompt, extensionRunner: runner } = session;
  const { emitInput } = runner;
  const awaitingInput = new WeakSet<Submission>();
  let possibleIdleStart = false;
  const observePrompt: AgentSession["prompt"] = (text, options) => {
    if (options?.source !== "extension") return current.run("user", () => prompt.call(session, text, options));
    const submission: Submission = {};
    awaitingInput.add(submission);
    return current.run(submission, async () => {
      let queued = false;
      try {
        await prompt.call(session, text, { ...options, preflightResult(result) {
          queued = result === "queued";
          options.preflightResult?.(result);
        } });
      } finally {
        submission.finished?.(queued);
        submission.finished = undefined;
      }
    });
  };
  const observeInput: typeof emitInput = (...args) => {
    const send = () => emitInput.apply(runner, args);
    if (args[2] !== "extension") return current.exit(send);
    const prompt = current.getStore();
    if (prompt && prompt !== "user" && awaitingInput.delete(prompt)) return send();
    // When streaming, Pi always supplies a lane for steer/followUp. A
    // pre-bound prompt without one cannot queue: Pi will reject it if
    // still streaming, or it can become the next idle prompt.
    const missingLane = session.isStreaming && !args[3];
    const submission: Submission = {};
    const result = current.run(submission, send);
    function finish(queued: boolean) {
      submission.finished?.(queued);
      submission.finished = undefined;
    }
    // Return Pi's original promise. An extra await here would let a
    // concurrent user input overtake automation in the same queue.
    void result.then(reply => {
      const accepted = reply?.action !== "handled";
      // A previously queued follow-up cannot be the initial prompt. Only
      // an unwrapped submission leaving its hooks idle could start a run.
      if (accepted && !session.isStreaming) possibleIdleStart = true;
      finish(accepted && !missingLane);
    }, () => finish(false));
    return result;
  };
  session.prompt = observePrompt;
  runner.emitInput = observeInput;
  return {
    current: () => current.getStore(),
    possibleIdleStart: () => possibleIdleStart,
    settled() { possibleIdleStart = false; },
    stop() {
      if (session.prompt === observePrompt) session.prompt = prompt;
      if (runner.emitInput === observeInput) runner.emitInput = emitInput;
      current.disable();
    },
  };
}
