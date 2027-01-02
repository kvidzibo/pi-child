import { addAbortListener } from "node:events";
import type { Configured, Settings } from "./config.ts";
import { validCost, type ChildUsage } from "./usage.ts";
import { defaultStalls } from "./stall-settings.ts";
import { monotonicMs, StallMonitor, type Activity, type Retry } from "./stalls.ts";

type Limits = Pick<Settings, "concurrency" | "launches" | "timeoutMinutes" | "stalls">;
type Ended = "completed" | "failed" | "cancelled";
type State = "queued" | "running" | Ended;

export type Outcome<T> = { taskId: number } & (
  ({ value: T } | { error: string; cancelled: false } | { error: string; cancelled: true; started: boolean }) & { retry?: Retry } | { notice: string });
export interface ChildControls {
  deadline: number;
  commandTimeout: number;
  wrapUp: AbortSignal;
  toolStarted(): void;
}
export type RecordUsage = (usage: Promise<ChildUsage>, stop?: () => ChildUsage) => void;
type Run<T> = (signal: AbortSignal, recordUsage: RecordUsage,
  recordContext: (usage: unknown, totals?: ChildUsage) => void, monitor: StallMonitor | undefined, controls: ChildControls) => Promise<T>;

type ChildContext = { tokens: number; contextWindow: number };

// Both worker IPC and saved sessions can contain unrecognised or partial data.
function readContext(data: unknown) {
  const usage = data as ChildContext | undefined;
  if (!usage || !Number.isSafeInteger(usage.tokens) || usage.tokens < 0 ||
      !Number.isSafeInteger(usage.contextWindow) || usage.contextWindow <= 0) return;
  return { tokens: usage.tokens, contextWindow: usage.contextWindow };
}

type Profile = Pick<Configured, "model" | "thinking">;

// Copy only the display fields, never the worker's provider route or preset.
function readProfile(data: unknown): Profile | undefined {
  const { model, thinking } = (data ?? {}) as Profile;
  if (typeof model !== "string" || !model.trim() || typeof thinking !== "string" || !thinking.trim() ||
      /\p{Cc}/u.test(model) || /\p{Cc}/u.test(thinking)) return;
  return { model, thinking };
}

interface Task<T> extends ChildUsage {
  taskId: number;
  profile?: Profile;
  parentTokens?: number;
  estimatedContextSaved?: number;
  name: string;
  state: State;
  output?: string;
  startedAt?: number;
  finishedAt?: number;
  context?: ChildContext;
  toolCalls?: number;
  wrapRequested?: boolean;
  killed?: boolean;
  // The parent stopped this child itself.
  stopped?: boolean;
  accounting?: Promise<void>;
  activity?: Activity;
  monitor?: StallMonitor;
  controller?: AbortController;
  wrapUp?: AbortController;
  execution?: AbortSignal;
  result?: Promise<Outcome<T>>;
}

// Never show gross savings while the report is still waiting for a turn boundary.
// The scan may finish on either side of delivery.
function updateSavings(task: Task<unknown>) {
  if (task.result || task.workTokens === undefined) return;
  task.estimatedContextSaved = task.workTokens - (task.parentTokens ?? 0);
}

function readSnapshot(data: unknown) {
  const saved = data as Awaited<ReturnType<Manager["snapshot"]>> | undefined;
  if (!saved || !Number.isSafeInteger(saved.completed) || saved.completed < 0 ||
      !Number.isSafeInteger(saved.failed) || saved.failed < 0 || !Array.isArray(saved.tasks)) return;
  // Snapshots from before the cancelled state counted those children as failed.
  const cancelled = saved.cancelled ?? 0;
  if (!Number.isSafeInteger(cancelled) || cancelled < 0) return;
  const next = saved.completed + saved.failed + cancelled + 1;
  if (!Number.isSafeInteger(next) || !saved.tasks.every(t => t && Number.isSafeInteger(t.taskId) &&
      t.taskId > 0 && t.taskId < next && typeof t.name === "string" &&
      (t.state === "completed" || t.state === "failed" || t.state === "cancelled") &&
      (t.elapsed === null ? t.state !== "completed" : Number.isFinite(t.elapsed) && t.elapsed >= 0))) return;
  return { ...saved, cancelled };
}

export class Manager<T = unknown> {
  limits: Limits;
  tasks: Task<T>[] = [];
  // The overview spans requests; scheduling and result delivery use only tasks.
  allTasks: Task<T>[] = [];
  completed = 0;
  failed = 0;
  cancelled = 0;
  launches = 0;
  // A user message can raise the limit until the parent settles.
  private raised = 0;
  lastFinished?: Task<T>;
  // Children whose savings changed since they were last saved.
  reread = new Set<number>();
  private nextId = 1;
  private running = 0;
  private pending = new Set<() => void>();
  private lifetime = new AbortController();
  private waiters = new Set<() => void>();
  private update: () => void;

  constructor(limits: Limits, update: () => void) {
    this.limits = limits;
    this.update = update;
  }

  get finished() {
    return this.completed + this.failed + this.cancelled;
  }

  // At settlement every admitted task has contributed exactly one count.
  // Store durations, not process-relative timestamps or result promises.
  async snapshot(savedCount = 0) {
    // Persist each prompt once, including work collected before a steer.
    const tasks = this.allTasks.filter(t => (t.taskId > savedCount || this.reread.has(t.taskId)) && t.state !== "queued" && t.state !== "running");
    const currentIds = new Set(this.tasks.map(t => t.taskId));
    const { completed, failed, cancelled, launches, lastFinished } = this;
    // Wait for usage only at persistence time, never on the result-delivery path.
    await Promise.all(tasks.map(task => task.accounting));
    return {
      completed, failed, cancelled, launches, lastId: lastFinished?.taskId,
      tasks: tasks.map(({ taskId, profile, name, state, output, startedAt, finishedAt, tokens, estimatedContextSaved,
        cost, partial, context, toolCalls, wrapRequested, killed }) => ({
        taskId, name, state, elapsed: startedAt === undefined ? null : finishedAt! - startedAt,
        ...(profile && { profile }), ...(output && { output }),
        ...(toolCalls !== undefined && { toolCalls }), ...(wrapRequested && { wrapRequested }), ...(killed && { killed }),
        ...(cost !== undefined && { cost }), ...(partial && { partial }),
        ...(estimatedContextSaved !== undefined && { estimatedContextSaved }),
        ...(tokens && { tokens }), ...(context && { context }), ...(!currentIds.has(taskId) && { priorRequest: true }),
      })),
    };
  }

  restore(data: unknown, earlier: unknown[] = []) {
    const saved = readSnapshot(data);
    this.completed = saved?.completed ?? 0;
    this.failed = saved?.failed ?? 0;
    this.cancelled = saved?.cancelled ?? 0;
    this.nextId = this.finished + 1;
    this.reread.clear();
    // Rereading a report saves its row again. Keep the latest row per ID.
    const tasks = new Map<number, Task<T>>();
    for (const snapshot of saved ? [...earlier.map(readSnapshot), saved] : []) {
      for (const { taskId, profile, name, state, output, elapsed, tokens, estimatedContextSaved,
        cost, partial, context, toolCalls, wrapRequested, killed } of snapshot?.tasks ?? []) {
        if (taskId >= this.nextId) continue;
        tasks.set(taskId, {
          taskId, name, state, ...(elapsed === null ? {} : { startedAt: 0, finishedAt: elapsed }),
          profile: readProfile(profile),
          output: typeof output === "string" ? output : undefined,
          cost: validCost(cost) ? cost : undefined, partial: partial === true,
          tokens: tokens !== undefined && Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined,
          // Rereading a restored report counts against its saved estimate.
          workTokens: Number.isSafeInteger(estimatedContextSaved) ? estimatedContextSaved : undefined,
          estimatedContextSaved: Number.isSafeInteger(estimatedContextSaved) ? estimatedContextSaved : undefined,
          context: readContext(context),
          toolCalls: toolCalls !== undefined && Number.isSafeInteger(toolCalls) && toolCalls >= 0 ? toolCalls : undefined,
          wrapRequested: wrapRequested === true,
          // Before 0.57.0, children killed by the user counted as failed.
          killed: state !== "completed" && killed === true,
        });
      }
    }
    this.allTasks = [...tasks.values()];
    this.tasks = saved?.tasks.filter(t => !t.priorRequest).map(t => tasks.get(t.taskId)!) ?? [];
    // The budget can span multiple deltas, and a steer can retain running
    // children from an earlier budget. Only legacy snapshots rely on rows.
    this.launches = saved && Number.isSafeInteger(saved.launches) && saved.launches >= 0 && saved.launches < this.nextId
      ? saved.launches : this.tasks.length;
    this.lastFinished = saved?.lastId === undefined ? undefined : tasks.get(saved.lastId);
  }

  configure(limits: Limits) {
    this.limits = limits;
    this.drain();
    this.update();
  }

  get concurrency() {
    return Math.max(this.limits.concurrency, this.raised);
  }

  raiseConcurrency(children: number) {
    this.raised = Math.max(this.raised, children);
    this.drain();
    this.update();
  }

  resetConcurrency() {
    if (!this.raised) return;
    this.raised = 0;
    this.update();
  }

  newRequest() {
    // Steering can start a fresh budget while earlier children are still running.
    this.launches = 0;
    this.tasks = this.tasks.filter(task => task.result);
    this.update();
  }

  accountParent(taskId: number, tokens: number) {
    const task = this.allTasks.findLast(t => t.taskId === taskId);
    if (!task) return;
    task.parentTokens = (task.parentTokens ?? 0) + tokens;
    updateSavings(task);
    if (task.estimatedContextSaved !== undefined) this.update();
    return task.estimatedContextSaved;
  }

  requestWrapUp(taskId: number) {
    const task = this.tasks.find(t => t.taskId === taskId);
    if (!task?.wrapUp || task.execution?.aborted || task.wrapRequested) return false;
    task.wrapRequested = true;
    task.wrapUp.abort();
    this.update();
    return true;
  }

  kill(taskId: number) {
    const task = this.tasks.find(t => t.taskId === taskId);
    if (!task?.controller || task.execution?.aborted || !task.wrapRequested) return false;
    task.killed = true;
    task.controller.abort(new Error("Killed by user."));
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
    this.update(); // Cancelled tasks have no report to refresh their savings.
    return results;
  }

  get outstanding() {
    return this.tasks.some(task => task.result);
  }

  async cancelTask(taskId: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const task = this.tasks.find(t => t.taskId === taskId);
    if (!task?.controller) throw new Error("No active child #" + taskId);
    const started = task.startedAt !== undefined;
    if (!task.execution?.aborted) task.stopped = true;
    task.controller.abort(new Error("Stopped by parent." + (started ? " Check for partial edits before retrying." : "")));
    await task.result;
    return started;
  }

  // Synchronize without claiming reports until tool_result or turn_end.
  async wait(signal?: AbortSignal, selected = this.tasks.filter(t => t.result)) {
    while (!signal?.aborted && selected.some(t => t.controller) && !selected.some(t => t.monitor?.hasNotice)) {
      const wake = Promise.withResolvers<void>();
      const listener = signal && addAbortListener(signal, () => wake.resolve());
      this.waiters.add(wake.resolve);
      try {
        await wake.promise;
      } finally {
        this.waiters.delete(wake.resolve);
        listener?.[Symbol.dispose]();
      }
    }
  }

  async collect(wait: boolean, signal?: AbortSignal): Promise<Outcome<T>[]> {
    const selected = this.tasks.filter(t => t.result);
    while (true) {
      if (wait) await this.wait(signal, selected);
      if (signal?.aborted) return [];
      const joining = wait && selected.some(t => t.controller);
      const ready = selected.filter(t => t.result && !t.controller);
      const outcomes = await Promise.all(ready.map(t => t.result!));
      // Only claim after the final await. A concurrent collector may have
      // consumed an alert or an interrupted wait may still need its results.
      if (signal?.aborted) return [];
      const results = outcomes.filter((_, i) => {
        if (!ready[i].result) return false;
        delete ready[i].result;
        updateSavings(ready[i]); // A cancelled child may have no report to charge.
        return true;
      });
      for (const task of selected) {
        const notice = task.monitor?.take();
        if (notice) results.push({ taskId: task.taskId, notice });
      }
      if (!joining || results.length) return results;
    }
  }

  private wake() {
    for (const notify of this.waiters) notify();
  }

  private drain() {
    while (this.pending.size && this.running < this.concurrency && !this.lifetime.signal.aborted) {
      const start = this.pending.values().next().value!;
      this.pending.delete(start);
      this.running++;
      start();
    }
  }

  submit(name: string, caller: AbortSignal | undefined, run: Run<T>, profile?: Profile) {
    const controller = new AbortController();
    const signal = AbortSignal.any([this.lifetime.signal, controller.signal, ...(caller ? [caller] : [])]);
    signal.throwIfAborted();
    // Reserve at admission, not spawn: a parallel batch must not overbook the budget.
    if (this.launches >= this.limits.launches) {
      throw new Error("Child launch limit reached for this user request. Finish without further delegation.");
    }
    this.launches++;
    const taskId = this.nextId++;
    const task: Task<T> = { taskId, profile: readProfile(profile), name, state: "queued", controller };
    this.tasks.push(task);
    this.allTasks.push(task);
    task.result = this.execute(task, signal, run);
    return taskId;
  }

  // Give final scans their own grace period, even for cancelled workers. All
  // tasks account concurrently, so settlement waits at most one grace period.
  private async account(task: Task<T>, usage: Promise<ChildUsage>, stop?: () => ChildUsage) {
    const expired = Promise.withResolvers<undefined>();
    const timer = setTimeout(expired.resolve, 1000);
    try {
      const saved = await Promise.race([usage, expired.promise]).catch(() => undefined);
      // Keep IPC estimates and any completed attempts, not a synthetic zero.
      const totals = saved ?? stop?.();
      if (totals) {
        task.tokens = totals.tokens;
        task.workTokens = totals.workTokens ?? task.workTokens;
        updateSavings(task);
        task.cost = totals.cost;
      }
      task.partial = !saved || saved.partial;
      this.update();
    } finally {
      clearTimeout(timer);
    }
  }

  private async execute(task: Task<T>, signal: AbortSignal, run: Run<T>): Promise<Outcome<T>> {
    // Keep the submitted timeout, but start its clock only after leaving the queue.
    const { timeoutMinutes, stalls = defaultStalls } = this.limits;
    const { taskId } = task;
    let cleanup: Disposable | undefined;
    let ended: Ended = "failed";
    try {
      const wrapUp = new AbortController();
      const timeoutMs = timeoutMinutes * 60_000;
      const { execution, deadline } = await new Promise<{ execution: AbortSignal; deadline: number }>((resolve, reject) => {
        const cancel = () => {
          this.pending.delete(start);
          task.workTokens = 0;
          reject(signal.reason);
        };
        const start = () => {
          signal.removeEventListener("abort", cancel);
          task.state = "running";
          task.startedAt = performance.now();
          task.toolCalls = 0;
          task.wrapUp = wrapUp;
          task.execution = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
          resolve({ execution: task.execution, deadline: monotonicMs() + timeoutMs });
        };
        signal.addEventListener("abort", cancel, { once: true });
        this.pending.add(start);
        this.drain();
        this.update();
      });
      if (execution.aborted) {
        task.cost = 0; // Cancelled after admission but before run() could start.
        task.workTokens = 0;
        throw execution.reason;
      }
      if (stalls.enabled) {
        task.monitor = new StallMonitor(stalls, task.startedAt!, timeoutMinutes, (activity, pending) => {
          task.activity = activity;
          if (pending) this.wake();
          this.update();
        });
        cleanup = addAbortListener(execution, () => task.monitor?.stop());
      }
      const value = await run(execution, (usage, stop) => {
        task.accounting = this.account(task, usage, stop).catch(() => {});
      }, (usage, totals) => {
        task.context = readContext(usage);
        if (totals) {
          task.workTokens = totals.workTokens;
          task.cost = totals.cost;
          task.partial = totals.partial;
        }
        this.update();
      }, task.monitor, {
        deadline, commandTimeout: stalls.commandTimeout,
        wrapUp: wrapUp.signal,
        toolStarted: () => {
          task.toolCalls!++;
          this.update();
        },
      });
      execution.throwIfAborted();
      // Keep only the runner's bounded report after collect() releases the result.
      if (value && typeof value === "object" && "text" in value && typeof value.text === "string") {
        task.output = value.text;
      }
      ended = "completed";
      return { taskId, value, ...(task.monitor?.retry && { retry: task.monitor.retry }) };
    } catch (error) {
      let message = error instanceof Error ? error.message : String(error);
      if (error instanceof DOMException && error.name === "TimeoutError" && task.activity) {
        message += ` (last activity: ${task.activity.label}; ${task.monitor?.completed} tools completed)`;
      }
      task.output = message;
      const retry = task.monitor?.retry && { retry: task.monitor.retry };
      // A child that had already failed or timed out keeps its own error, even if the parent then stops.
      if (task.killed) ended = "cancelled"; // The parent still learns that it failed.
      if (!signal.aborted || error !== signal.reason || task.killed) return { taskId, error: message, cancelled: false, ...retry };
      ended = "cancelled";
      return { taskId, error: message, cancelled: true, started: task.startedAt !== undefined, ...retry };
    } finally {
      cleanup?.[Symbol.dispose]();
      task.monitor?.stop();
      delete task.monitor;
      delete task.activity;
      delete task.controller;
      delete task.execution;
      delete task.wrapUp;
      this.wake();
      if (task.state !== "queued") {
        task.finishedAt = performance.now();
        this.lastFinished = task;
        this.running--;
      }
      task.state = ended;
      this[ended]++;
      this.drain();
      this.update();
    }
  }
}
