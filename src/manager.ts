import { addAbortListener } from "node:events";
import type { Settings } from "./config.ts";

type Limits = Pick<Settings, "concurrency" | "launches" | "timeoutMinutes">;
type State = "queued" | "running" | "completed" | "failed";
export type Outcome<T> = { taskId: number } & ({ value: T } | { error: string; cancelled: boolean });
export interface ChildControls {
  wrapUp: AbortSignal;
  recordToolCalls(count: number): void;
}
type Run<T> = (signal: AbortSignal, recordTokens: (tokens: Promise<number | undefined>) => void,
  recordContext: (usage: unknown) => void, controls: ChildControls) => Promise<T>;

type ChildContext = { tokens: number; contextWindow: number };

// Both worker IPC and saved sessions can contain unrecognised or partial data.
function readContext(data: unknown) {
  const usage = data as ChildContext | undefined;
  if (!usage || !Number.isSafeInteger(usage.tokens) || usage.tokens < 0 ||
      !Number.isSafeInteger(usage.contextWindow) || usage.contextWindow <= 0) return;
  return { tokens: usage.tokens, contextWindow: usage.contextWindow };
}

interface Task<T> {
  taskId: number;
  name: string;
  state: State;
  startedAt?: number;
  finishedAt?: number;
  tokens?: number;
  context?: ChildContext;
  toolCalls?: number;
  wrapRequested?: boolean;
  killed?: boolean;
  accounting?: Promise<void>;
  result?: Promise<Outcome<T>>;
}

interface Active<T> {
  task: Task<T>;
  wrapUp: AbortController;
  kill: AbortController;
  execution: AbortSignal;
}

function readSnapshot(data: unknown) {
  const saved = data as Awaited<ReturnType<Manager["snapshot"]>> | undefined;
  if (!saved || !Number.isSafeInteger(saved.completed) || saved.completed < 0 ||
      !Number.isSafeInteger(saved.failed) || saved.failed < 0 || !Array.isArray(saved.tasks)) return;
  const next = saved.completed + saved.failed + 1;
  if (!Number.isSafeInteger(next) || !saved.tasks.every(t => t && Number.isSafeInteger(t.taskId) &&
      t.taskId > 0 && t.taskId < next && typeof t.name === "string" &&
      (t.state === "completed" || t.state === "failed") &&
      (t.elapsed === null ? t.state === "failed" : Number.isFinite(t.elapsed) && t.elapsed >= 0))) return;
  return saved;
}

export class Manager<T = unknown> {
  limits: Limits;
  tasks: Task<T>[] = [];
  // The overview spans requests; scheduling and result delivery use only tasks.
  allTasks: Task<T>[] = [];
  completed = 0;
  failed = 0;
  lastFinished?: Task<T>;
  private nextId = 1;
  private launches = 0;
  private active = new Map<number, Active<T>>();
  private pending = new Set<() => void>();
  private lifetime = new AbortController();
  private update: () => void;

  constructor(limits: Limits, update: () => void) {
    this.limits = limits;
    this.update = update;
  }

  // At settlement every admitted task has contributed exactly one count.
  // Store durations, not process-relative timestamps or result promises.
  async snapshot(savedCount = 0) {
    // Persist each prompt once, including work collected before a steer.
    const tasks = this.allTasks.filter(t => t.taskId > savedCount && (t.state === "completed" || t.state === "failed"));
    const currentIds = new Set(this.tasks.map(t => t.taskId));
    const { completed, failed, lastFinished } = this;
    // Wait for usage only at persistence time, never on the result-delivery path.
    await Promise.all(tasks.map(task => task.accounting));
    return {
      completed, failed, lastId: lastFinished?.taskId,
      tasks: tasks.map(({ taskId, name, state, startedAt, finishedAt, tokens, context, toolCalls, wrapRequested, killed }) => ({
        taskId, name, state, elapsed: startedAt === undefined ? null : finishedAt! - startedAt,
        ...(toolCalls !== undefined && { toolCalls }), ...(wrapRequested && { wrapRequested }), ...(killed && { killed }),
        ...(tokens && { tokens }), ...(context && { context }), ...(!currentIds.has(taskId) && { priorRequest: true }),
      })),
    };
  }

  restore(data: unknown, earlier: unknown[] = []) {
    const saved = readSnapshot(data);
    this.completed = saved?.completed ?? 0;
    this.failed = saved?.failed ?? 0;
    this.nextId = this.completed + this.failed + 1;
    // Older snapshots can repeat the last finished task. Keep one row per ID.
    const tasks = new Map<number, Task<T>>();
    for (const snapshot of saved ? [...earlier.map(readSnapshot), saved] : []) {
      for (const { taskId, name, state, elapsed, tokens, context, toolCalls, wrapRequested, killed } of snapshot?.tasks ?? []) {
        if (taskId >= this.nextId) continue;
        tasks.set(taskId, {
          taskId, name, state, ...(elapsed === null ? {} : { startedAt: 0, finishedAt: elapsed }),
          tokens: tokens !== undefined && Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined,
          context: readContext(context),
          toolCalls: toolCalls !== undefined && Number.isSafeInteger(toolCalls) && toolCalls >= 0 ? toolCalls : undefined,
          wrapRequested: wrapRequested === true,
          killed: state === "failed" && killed === true,
        });
      }
    }
    this.allTasks = [...tasks.values()];
    this.tasks = saved?.tasks.filter(t => !t.priorRequest).map(t => tasks.get(t.taskId)!) ?? [];
    this.lastFinished = saved?.lastId === undefined ? undefined : tasks.get(saved.lastId);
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

  requestWrapUp(taskId: number) {
    const child = this.active.get(taskId);
    if (!child || child.execution.aborted || child.task.wrapRequested) return false;
    child.task.wrapRequested = true;
    child.wrapUp.abort();
    this.update();
    return true;
  }

  kill(taskId: number) {
    const child = this.active.get(taskId);
    if (!child || child.execution.aborted || !child.task.wrapRequested) return false;
    child.task.killed = true;
    child.kill.abort(new Error("Killed by user."));
    this.update();
    return true;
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
    while (this.pending.size && this.active.size < this.limits.concurrency && !this.lifetime.signal.aborted) {
      const start = this.pending.values().next().value!;
      this.pending.delete(start);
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
    this.allTasks.push(task);
    task.result = this.execute(task, signal, run);
    return taskId;
  }

  private async execute(task: Task<T>, signal: AbortSignal, run: Run<T>): Promise<Outcome<T>> {
    // Keep the submitted timeout, but start its clock only after leaving the queue.
    const { timeoutMinutes } = this.limits;
    const { taskId } = task;
    try {
      const { execution, wrapUp } = await new Promise<Active<T>>((resolve, reject) => {
        const cancel = () => {
          this.pending.delete(start);
          reject(signal.reason);
        };
        const start = () => {
          signal.removeEventListener("abort", cancel);
          task.state = "running";
          task.startedAt = performance.now();
          task.toolCalls = 0;
          const kill = new AbortController();
          // A user kill is a reportable failure, not cancellation of the parent's request.
          const execution = AbortSignal.any([signal, kill.signal, AbortSignal.timeout(timeoutMinutes * 60_000)]);
          const child = { task, kill, execution, wrapUp: new AbortController() };
          this.active.set(taskId, child);
          resolve(child);
        };
        signal.addEventListener("abort", cancel, { once: true });
        this.pending.add(start);
        this.drain();
        this.update();
      });
      execution.throwIfAborted();
      const value = await run(execution, usage => {
        task.accounting = usage.then(tokens => {
          task.tokens = tokens;
          this.update();
        }).catch(() => {});
      }, usage => {
        task.context = readContext(usage);
        this.update();
      }, {
        wrapUp: wrapUp.signal,
        recordToolCalls: count => {
          if (task.state !== "running" || !Number.isSafeInteger(count) || count <= task.toolCalls!) return;
          task.toolCalls = count;
          this.update();
        },
      });
      execution.throwIfAborted();
      task.state = "completed";
      return { taskId, value };
    } catch (error) {
      return { taskId, error: error instanceof Error ? error.message : String(error), cancelled: signal.aborted && !task.killed };
    } finally {
      if (task.state !== "queued") {
        task.finishedAt = performance.now();
        this.lastFinished = task;
        this.active.delete(taskId);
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
