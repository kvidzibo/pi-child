import { AsyncLocalStorage } from "node:async_hooks";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai/compat";
import { AgentSession, type ExtensionContext } from "@earendil-works/pi-coding-agent";

// Pi 1.10/1.11 expose input source before async transforms, but neither the
// disposition nor a submission ID to extensions. The public SDK calls do
// span preflight. Correlate them without changing prompts or attachments.
type Submission = { finished?: () => void };
const current = new AsyncLocalStorage<Submission>();
const sessions = new WeakSet<ExtensionContext["sessionManager"]>();
let uninstall: (() => void) | undefined;
let users = 0;

function observe<T>(session: AgentSession, automated: boolean, send: () => Promise<T>) {
  if (!sessions.has(session.sessionManager)) return send();
  // A user submission nested in an automated run must not inherit its source.
  if (!automated) return current.getStore() ? current.exit(send) : send();
  const submission: Submission = {};
  return current.run(submission, send).finally(() => {
    submission.finished?.();
    submission.finished = undefined;
  });
}

function install() {
  const proto = AgentSession.prototype;
  const { prompt, steer, followUp } = proto;
  const wrapped: Pick<AgentSession, "prompt" | "steer" | "followUp"> = {
    prompt(this: AgentSession, text, options) {
      return observe(this, options?.source === "extension", () => prompt.call(this, text, options));
    },
    steer(this: AgentSession, text, images, options) {
      return observe(this, options?.source === "extension", () => steer.call(this, text, images, options));
    },
    followUp(this: AgentSession, text, images, options) {
      return observe(this, options?.source === "extension", () => followUp.call(this, text, images, options));
    },
  };
  Object.assign(proto, wrapped);
  return () => {
    if (proto.prompt === wrapped.prompt) proto.prompt = prompt;
    if (proto.steer === wrapped.steer) proto.steer = steer;
    if (proto.followUp === wrapped.followUp) proto.followUp = followUp;
  };
}

export function observeSubmissions(ctx: ExtensionContext) {
  const session = ctx.sessionManager;
  sessions.add(session);
  uninstall ??= install();
  users++;
  // SDK dispose() need not emit session_shutdown.
  const unregister = registerSessionResourceCleanup(id => {
    if (id === session.getSessionId()) stop();
  });
  function stop() {
    if (!sessions.delete(session)) return;
    unregister();
    if (!--users) {
      uninstall?.();
      uninstall = undefined;
    }
  }
  return stop;
}

export function automation() {
  return current.getStore();
}
