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

// The input event precedes async rewrites. Only the SDK submission spans
// those hooks and tells us whether a message actually entered the queue.
export interface Submission {
  finished?: (queued: boolean) => void;
}

export function observeSubmissions(session: AgentSession) {
  const current = new AsyncLocalStorage<Submission | "user">();
  const { prompt, steer, followUp } = session;
  function observe<T>(automated: boolean, send: () => Promise<T>) {
    // Nested user submissions must not inherit an automated parent's source.
    if (!automated) return current.run("user", send);
    const submission: Submission = {};
    return current.run(submission, async () => {
      let queued = false;
      try {
        const result = await send();
        queued = result === "queued";
        return result;
      } finally {
        submission.finished?.(queued);
        submission.finished = undefined;
      }
    });
  }
  const wrapped: Pick<AgentSession, "prompt" | "steer" | "followUp"> = {
    prompt(text, options) {
      return observe(options?.source === "extension", () => {
        const submission = current.getStore();
        if (!submission || submission === "user") return prompt.call(session, text, options);
        return prompt.call(session, text, { ...options, preflightResult(result) {
          submission.finished?.(result === "queued");
          submission.finished = undefined;
          options?.preflightResult?.(result);
        } });
      });
    },
    steer(text, images, options) {
      return observe(options?.source === "extension", () => steer.call(session, text, images, options));
    },
    followUp(text, images, options) {
      return observe(options?.source === "extension", () => followUp.call(session, text, images, options));
    },
  };
  Object.assign(session, wrapped);
  return {
    current: () => current.getStore(),
    stop() {
      if (session.prompt === wrapped.prompt) session.prompt = prompt;
      if (session.steer === wrapped.steer) session.steer = steer;
      if (session.followUp === wrapped.followUp) session.followUp = followUp;
      current.disable();
    },
  };
}
