import type { StallSettings } from "./stall-settings.ts";

export interface Activity {
  label: string;
  since: number;
  warning: boolean;
  timeoutMinutes: number;
}

type Phase = { label: string; since: number; reported: number };

// Node's monotonic clock is shared by local processes, unlike performance.now().
// Wall-clock adjustments must not move a worker's deadline relative to the hard timeout.
export function monotonicMs() {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

// Only a command category crosses the IPC boundary. Arguments, paths, shell
// substitutions and arbitrary command text can contain credentials or instructions.
export function toolLabel(name: string, args: unknown) {
  if (name !== "bash") return /^[\w.-]{1,48}$/.test(name) ? name : "custom";
  const command = (args as { command?: unknown })?.command;
  const program = typeof command === "string" && command.trimStart().split(/\s/, 1)[0];
  return program && /^(find|rg|git|npm|pnpm|yarn|node|python3?|cargo|make|go|gradle|mvn|pytest|sleep|curl|docker|adb)$/.test(program)
    ? `bash (${program} …)` : "bash";
}

// A single next-deadline timer per child, independent of UI refreshes and
// streaming traffic. Claim notices at delivery, not when the threshold fires:
// a slow parent may never need to hear about a transient incident.
export interface Retry {
  cause: "startup" | "model";
  /** Time from leaving the queue until the replacement started. */
  elapsedMs: number;
  /** Absent if the first attempt stalled before a worker was launched. */
  firstSessionId?: string;
}

export class StallMonitor {
  retry?: Retry;
  readonly settings: StallSettings;
  private start: number;
  private minutes: number;
  private update: (activity: Activity, pending: boolean) => void;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private retrying = false;
  private startupTimeout?: () => void;
  private tools = new Map<string, Phase>();
  private model?: Phase;
  private idle: Phase;
  private runtimeReported = 0;
  private recovered = false;
  private pending?: { text: string; phase: Phase; level: number; runtime: number };
  completed = 0;
  toolStarted = false;

  constructor(settings: StallSettings, start: number, minutes: number, update: StallMonitor["update"]) {
    this.settings = settings;
    this.start = start;
    this.minutes = minutes;
    this.update = update;
    this.idle = { label: "Starting", since: start, reported: 0 };
  }

  begin(retry: boolean, startupTimeout?: () => void) {
    this.startupTimeout = startupTimeout;
    this.retrying = retry;
    this.model = undefined;
    this.idle = { label: retry ? "Restarting" : "Starting", since: performance.now(), reported: 0 };
    this.check();
  }

  // Called only for the current worker. Tool IDs distinguish concurrent and
  // nested calls; the oldest active call always reaches each threshold first.
  event(message: object) {
    const { type, id, label } = message as Record<string, unknown>;
    const since = performance.now();
    if (type === "model") {
      this.model = { label: this.retrying ? "Model retry" : "Model response", since, reported: 0 };
    } else if (type === "model-end") {
      if (this.model?.reported) this.recovered = true;
      this.model = undefined;
      this.retrying = false;
    } else if (type === "tool" && typeof id === "string" && !this.tools.has(id)) {
      this.toolStarted = true;
      const name = typeof label === "string" && /^[\w.()-][\w.() …-]{0,60}$/.test(label) ? label : "custom";
      this.tools.set(id, { label: `Tool: ${name}`, since, reported: 0 });
    } else if (type === "tool-end" && typeof id === "string" && this.tools.has(id)) {
      if (this.tools.get(id)?.reported) this.recovered = true;
      this.tools.delete(id);
      this.completed++;
    } else return;
    const started = !!this.startupTimeout;
    this.startupTimeout = undefined;
    this.idle = { label: "Between turns", since, reported: 0 };
    this.check();
    return started;
  }

  get hasNotice() { return !!this.pending; }

  take() {
    if (!this.pending) return;
    const { text, phase, level, runtime } = this.pending;
    this.pending = undefined;
    phase.reported = level;
    this.runtimeReported = runtime;
    this.recovered = false;
    return text;
  }

  stop() {
    this.stopped = true;
    this.startupTimeout = undefined;
    clearTimeout(this.timer);
    this.pending = undefined;
  }

  private check() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    const now = performance.now();
    const s = this.settings;
    const budget = this.minutes * 60_000;
    const remaining = this.start + budget - now;
    let next = Infinity;
    const due = (since: number, ms: number) => {
      if (!ms) return false;
      const delay = since + ms - now;
      if (delay <= 0) return true;
      next = Math.min(next, delay);
      return false;
    };
    const tool = this.tools.values().next().value;
    const phase = tool ?? this.model ?? this.idle;
    const runtime = due(this.start, budget * s.runtimeFinal / 100) ? s.runtimeFinal :
      due(this.start, budget * s.runtimeNotify / 100) ? s.runtimeNotify : 0;
    let warning = due(this.start, budget * s.runtimeWarn / 100);
    let level = 0;
    if (this.startupTimeout) {
      warning ||= due(phase.since, s.startupWarn * 1000);
      if (due(phase.since, s.startupTimeout * 1000) && remaining > 0) {
        const expire = this.startupTimeout;
        this.startupTimeout = undefined;
        expire();
        return;
      }
    } else if (tool) {
      warning ||= due(phase.since, s.toolWarn * 1000);
      level = due(phase.since, s.toolEscalate * 1000) ? 2 : due(phase.since, s.toolNotify * 1000) ? 1 : 0;
    } else if (this.model) {
      warning ||= due(phase.since, s.modelWarn * 1000);
      // Only the worker can safely authorize a retry. Give its local timer a
      // moment to report; a wedged worker must still generate a warning.
      const eligible = s.retry && !this.toolStarted;
      if (due(phase.since, s.modelRetry * 1000 + (eligible ? 1000 : 0))) level = 2;
      else if (this.retrying && due(phase.since, s.retryNotify * 1000)) level = 1;
    }
    this.pending = undefined;
    if (s.notifyParent && remaining > 0) {
      const slow = level > phase.reported;
      const late = runtime > this.runtimeReported;
      if (slow || late || this.recovered) {
        const reason = [slow && (level === 2 && tool ? "still slow" : "slow"), late && `${runtime}% of timeout reached`]
          .filter(Boolean).join("; ") || "activity resumed";
        const seconds = Math.floor((now - phase.since) / 1000);
        const text = `${reason}: ${phase.label} (${seconds}s); ${this.completed} tools completed, ` +
          `${Math.ceil(remaining / 1000)}s left at observation. Still running.`;
        this.pending = { text, phase, level, runtime };
      }
    }
    if (next < remaining) this.timer = setTimeout(() => this.check(), Math.ceil(next));
    this.update({ label: phase.label, since: phase.since, warning: warning || !!level || !!runtime,
      timeoutMinutes: this.minutes }, this.hasNotice);
  }
}
