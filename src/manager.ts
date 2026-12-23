import type { Settings } from "./config.ts";

type Limits = Pick<Settings, "concurrency" | "launches" | "timeoutMinutes">;
type State = "queued" | "running" | "completed" | "failed";
interface Task { name: string; state: State }

export class Manager {
  limits: Limits;
  tasks: Task[] = [];
  private running = 0;
  private pending = new Set<() => void>();
  private lifetime = new AbortController();
  private update: () => void;

  constructor(limits: Limits, update: () => void) {
    this.limits = limits;
    this.update = update;
  }

  configure(limits: Limits) {
    this.limits = limits;
    this.drain();
    this.update();
  }

  newRequest() {
    this.tasks = [];
    this.update();
  }

  stop() {
    this.lifetime.abort(new Error("Pi Child disabled."));
  }

  private drain() {
    while (this.pending.size && this.running < this.limits.concurrency && !this.lifetime.signal.aborted) {
      const start = this.pending.values().next().value!;
      this.pending.delete(start);
      this.running++;
      start();
    }
  }

  async submit<T>(name: string, caller: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>) {
    const signal = caller ? AbortSignal.any([caller, this.lifetime.signal]) : this.lifetime.signal;
    signal.throwIfAborted();
    // Reserve at admission, not spawn: a parallel batch must not overbook the budget.
    if (this.tasks.length >= this.limits.launches) {
      throw new Error("Child launch limit reached for this user request. Finish without further delegation.");
    }
    // Keep the submitted timeout, but start its clock only after leaving the queue.
    const { timeoutMinutes } = this.limits;
    const task: Task = { name, state: "queued" };
    this.tasks.push(task);
    try {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          this.pending.delete(start);
          reject(signal.reason);
        };
        const start = () => {
          signal.removeEventListener("abort", cancel);
          task.state = "running";
          resolve();
        };
        signal.addEventListener("abort", cancel, { once: true });
        this.pending.add(start);
        this.drain();
        this.update();
      });
      signal.throwIfAborted();
      const execution = AbortSignal.any([signal, AbortSignal.timeout(timeoutMinutes * 60_000)]);
      const result = await run(execution);
      execution.throwIfAborted();
      task.state = "completed";
      return result;
    } finally {
      if (task.state !== "queued") this.running--;
      if (task.state !== "completed") task.state = "failed";
      this.drain();
      this.update();
    }
  }
}
