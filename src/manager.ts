import { addAbortListener } from "node:events";
import type { Settings } from "./config.ts";

type Limits = Pick<Settings, "concurrency" | "launches" | "timeoutMinutes">;
type State = "queued" | "running" | "completed" | "failed";
export type Outcome<T> = { taskId: number } & ({ value: T } | { error: string; cancelled: boolean });
type Run<T> = (signal: AbortSignal, recordTokens: (tokens: Promise<number | undefined>) => void) => Promise<T>;
interface Task<T> {
  taskId: number;
  name: string;
  state: State;
  startedAt?: number;
  finishedAt?: number;
  tokens?: number;
  accounting?: Promise<void>;
  result?: Promise<Outcome<T>>;
}

export class Manager<T = unknown> {
  limits: Limits;
  tasks: Task<T>[] = [];
  // Keep session totals and one timer target without retaining every past prompt.
  completed = 0;
  failed = 0;
  lastFinished?: Task<T>;
  private nextId = 1;
  private launches = 0;
  private running = 0;
  private pending = new Set<() => void>();
  private lifetime = new AbortController();
  private update: () => void;

  constructor(limits: Limits, update: () => void) {
    this.limits = limits;
    this.update = update;
  }

  // At settlement every admitted task has contributed exactly one count.
  // Store durations, not process-relative timestamps or result promises.
  async snapshot() {
    const tasks = this.tasks.filter(task => task.finishedAt !== undefined);
    if (!tasks.length && this.lastFinished) tasks.push(this.lastFinished);
    const { completed, failed, lastFinished } = this;
    // Wait for usage only at persistence time, never on the result-delivery path.
    await Promise.all(tasks.map(task => task.accounting));
    return {
      completed, failed, lastId: lastFinished?.taskId,
      tasks: tasks.map(({ taskId, name, state, startedAt, finishedAt, tokens }) =>
        ({ taskId, name, state, elapsed: finishedAt! - startedAt!, ...(tokens && { tokens }) })),
    };
  }

  restore(data: unknown) {
    const saved = data as Awaited<ReturnType<Manager["snapshot"]>> | undefined;
    this.tasks = [];
    this.lastFinished = undefined;
    this.completed = this.failed = 0;
    this.nextId = 1;
    if (!saved || !Number.isSafeInteger(saved.completed) || saved.completed < 0 ||
        !Number.isSafeInteger(saved.failed) || saved.failed < 0 || !Array.isArray(saved.tasks)) return;
    const next = saved.completed + saved.failed + 1;
    if (!Number.isSafeInteger(next) || !saved.tasks.every(t => t && Number.isSafeInteger(t.taskId) &&
        t.taskId > 0 && t.taskId < next && typeof t.name === "string" &&
        (t.state === "completed" || t.state === "failed") && Number.isFinite(t.elapsed) && t.elapsed >= 0)) return;
    this.completed = saved.completed;
    this.failed = saved.failed;
    this.nextId = next;
    this.tasks = saved.tasks.map(({ taskId, name, state, elapsed, tokens }) => ({
      taskId, name, state, startedAt: 0, finishedAt: elapsed,
      tokens: tokens !== undefined && Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined,
    }));
    this.lastFinished = this.tasks.find(t => t.taskId === saved.lastId);
  }

  configure(limits: Limits) {
    this.limits = limits;
    this.drain();
    this.update();
  }

  newRequest() {
    // Steering can start a fresh budget while earlier children are still running.
    this.launches = 0;
    this.tasks = this.tasks.filter(task => task.result);
    this.update();
  }

  abort(reason: string) {
    this.lifetime.abort(new Error(reason));
  }

  async cancel(reason: string) {
    this.abort(reason);
    const results = await this.collect(true);
    this.lifetime = new AbortController();
    return results.filter(result => !("error" in result && result.cancelled));
  }

  get outstanding() {
    return this.tasks.some(task => task.result);
  }

  async collect(wait: boolean, signal?: AbortSignal) {
    if (signal?.aborted) return [];
    const selected = this.tasks.filter(task => task.result &&
      (wait || task.state === "completed" || task.state === "failed"));
    const completed = Promise.all(selected.map(task => task.result!));
    const interrupted = signal && Promise.withResolvers<undefined>();
    const listener = signal && interrupted && addAbortListener(signal, () => interrupted.resolve(undefined));
    try {
      const results = await (interrupted ? Promise.race([completed, interrupted.promise]) : completed);
      // Abort only this collection. Check again before claiming synchronously
      // so an interrupted wait cannot swallow results or deliver them twice.
      if (!results || signal?.aborted) return [];
      return results.filter((_, index) => {
        const task = selected[index];
        if (!task.result) return false;
        delete task.result;
        return true;
      });
    } finally {
      listener?.[Symbol.dispose]();
    }
  }

  private drain() {
    while (this.pending.size && this.running < this.limits.concurrency && !this.lifetime.signal.aborted) {
      const start = this.pending.values().next().value!;
      this.pending.delete(start);
      this.running++;
      start();
    }
  }

  submit(name: string, caller: AbortSignal | undefined, run: Run<T>) {
    const signal = caller ? AbortSignal.any([caller, this.lifetime.signal]) : this.lifetime.signal;
    signal.throwIfAborted();
    // Reserve at admission, not spawn: a parallel batch must not overbook the budget.
    if (this.launches >= this.limits.launches) {
      throw new Error("Child launch limit reached for this user request. Finish without further delegation.");
    }
    this.launches++;
    const taskId = this.nextId++;
    const task: Task<T> = { taskId, name, state: "queued" };
    this.tasks.push(task);
    task.result = this.execute(task, signal, run);
    return taskId;
  }

  private async execute(task: Task<T>, signal: AbortSignal, run: Run<T>): Promise<Outcome<T>> {
    // Keep the submitted timeout, but start its clock only after leaving the queue.
    const { timeoutMinutes } = this.limits;
    const { taskId } = task;
    try {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          this.pending.delete(start);
          reject(signal.reason);
        };
        const start = () => {
          signal.removeEventListener("abort", cancel);
          task.state = "running";
          task.startedAt = performance.now();
          resolve();
        };
        signal.addEventListener("abort", cancel, { once: true });
        this.pending.add(start);
        this.drain();
        this.update();
      });
      signal.throwIfAborted();
      const execution = AbortSignal.any([signal, AbortSignal.timeout(timeoutMinutes * 60_000)]);
      const value = await run(execution, usage => {
        task.accounting = usage.then(tokens => {
          task.tokens = tokens;
          this.update();
        }).catch(() => {});
      });
      execution.throwIfAborted();
      task.state = "completed";
      return { taskId, value };
    } catch (error) {
      return { taskId, error: error instanceof Error ? error.message : String(error), cancelled: signal.aborted };
    } finally {
      if (task.state !== "queued") {
        task.finishedAt = performance.now();
        this.lastFinished = task;
        this.running--;
      }
      if (task.state === "completed") {
        this.completed++;
      } else {
        task.state = "failed";
        this.failed++;
      }
      this.drain();
      this.update();
    }
  }
}
