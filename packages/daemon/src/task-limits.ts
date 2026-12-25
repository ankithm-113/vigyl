/**
 * Budget and loop limits per task (part 3 feature 160).
 *
 * A task is one command, self-heal run, runbook, workflow or investigation.
 * Each gets caps on model calls, tokens, wall time and estimated dollars
 * (priced like llm-budget.ts), and self-heal keeps its hard 3 retries on top.
 *
 * How it is enforced: runTask() puts the task in an AsyncLocalStorage, so
 * every model call made while it runs, however deep, finds it. Every provider
 * the daemon uses is wrapped by limitedProvider() (the Supervisor wraps its
 * own, the daemon the others), which refuses a call once any cap of any
 * enclosing task is reached and counts the call after it returns. A call that
 * crosses a cap runs (its cost is only known afterwards); nothing after it
 * does. Wall time is checked at every model call and every step boundary
 * (assertWithinLimits), and a timer marks the task as stopped the moment its
 * time is up, so the next boundary stops it and the person is told at once.
 *
 * Hitting a cap records why (task.hit), notifies once through the notifier
 * given to runTask (the daemon sends an alert), and never continues: every
 * later model call of that task throws LimitExceededError.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { z } from 'zod/v4';
import { SupervisorError } from './errors';
import type { LlmProvider, StructuredRequest, StructuredResponse } from './llm';
import { priceFor } from './llm-budget';
import type { TaskKind, TaskLimitValues } from './safe-config';

export type LimitName = 'model_calls' | 'tokens' | 'minutes' | 'usd' | 'retries';

export interface LimitHit {
  limit: LimitName;
  /** Plain language, for the person: what was reached and that the task stopped. */
  message: string;
  at: number;
}

export interface TaskUsage {
  modelCalls: number;
  tokens: number;
  usd: number;
  startedAt: number;
}

export class LimitExceededError extends SupervisorError {
  readonly hit: LimitHit;

  constructor(hit: LimitHit) {
    super(hit.message, 'budget');
    this.name = 'LimitExceededError';
    this.hit = hit;
  }
}

export type LimitNotifier = (task: TaskBudget, hit: LimitHit) => void;

export class TaskBudget {
  readonly id: string;
  readonly usage: TaskUsage;
  hit: LimitHit | undefined;
  private notified = false;

  constructor(
    readonly kind: TaskKind,
    readonly name: string,
    readonly limits: TaskLimitValues,
    private readonly notify: LimitNotifier | undefined,
    private readonly now: () => number,
  ) {
    this.id = 'task-' + randomBytes(4).toString('hex');
    this.usage = { modelCalls: 0, tokens: 0, usd: 0, startedAt: now() };
  }

  /** The first cap reached is the one recorded; later ones do not overwrite it. */
  stop(limit: LimitName, detail: string): LimitHit {
    if (this.hit === undefined) {
      this.hit = {
        limit,
        at: this.now(),
        message:
          'Stopped: this ' + this.kind + ' (' + this.name + ') reached its ' + describeLimit(limit) + ' limit (' + detail +
          '). Nothing more was run. Raise limits in vigyl.config.json (docs/LIMITS.md) if this was expected.',
      };
    }
    if (!this.notified) {
      this.notified = true;
      try {
        this.notify?.(this, this.hit);
      } catch {
        // A failing notifier must not change how the task stops.
      }
    }
    return this.hit;
  }

  /** The cap a new model call would break, or undefined. */
  check(): LimitHit | undefined {
    if (this.hit !== undefined) return this.hit;
    const elapsed = this.now() - this.usage.startedAt;
    if (elapsed >= this.limits.wallMs) return this.stop('minutes', minutes(elapsed) + ' of ' + minutes(this.limits.wallMs));
    if (this.usage.modelCalls >= this.limits.modelCalls) {
      return this.stop('model_calls', this.usage.modelCalls + ' of ' + this.limits.modelCalls + ' model calls');
    }
    if (this.usage.tokens >= this.limits.tokens) return this.stop('tokens', this.usage.tokens + ' of ' + this.limits.tokens + ' tokens');
    if (this.usage.usd >= this.limits.usd) return this.stop('usd', 'USD ' + this.usage.usd.toFixed(4) + ' of USD ' + this.limits.usd.toFixed(2) + ', estimated');
    return undefined;
  }

  record(tokens: number, usd: number): void {
    this.usage.modelCalls += 1;
    this.usage.tokens += Number.isFinite(tokens) && tokens > 0 ? Math.trunc(tokens) : 0;
    this.usage.usd += Number.isFinite(usd) && usd > 0 ? usd : 0;
  }
}

function describeLimit(limit: LimitName): string {
  switch (limit) {
    case 'model_calls':
      return 'model call';
    case 'tokens':
      return 'token';
    case 'minutes':
      return 'time';
    case 'usd':
      return 'estimated cost';
    default:
      return 'retry';
  }
}

function minutes(ms: number): string {
  return (ms / 60_000).toFixed(1) + ' min';
}

const storage = new AsyncLocalStorage<TaskBudget[]>();

/** The enclosing tasks, outermost first. */
export function currentTasks(): readonly TaskBudget[] {
  return storage.getStore() ?? [];
}

export function currentTask(): TaskBudget | undefined {
  const tasks = currentTasks();
  return tasks[tasks.length - 1];
}

/** The first cap reached by the current task or any task around it. */
export function limitHit(): LimitHit | undefined {
  for (const task of currentTasks()) {
    const hit = task.check();
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** For step boundaries: throws once any enclosing task is out of budget or time. */
export function assertWithinLimits(): void {
  const hit = limitHit();
  if (hit !== undefined) throw new LimitExceededError(hit);
}

export interface RunTaskOptions {
  notify?: LimitNotifier;
  now?: () => number;
  /** Called when the wall-time cap passes while the task still runs (the daemon kills the running command). */
  onTimeUp?: (task: TaskBudget) => void;
}

/**
 * Run `fn` as one task. The task's caps apply to every model call inside it
 * and to every task nested in it (a workflow's request step counts against
 * both the command and the workflow).
 */
export async function runTask<T>(
  kind: TaskKind,
  name: string,
  limits: TaskLimitValues,
  fn: (task: TaskBudget) => Promise<T>,
  options: RunTaskOptions = {},
): Promise<T> {
  const task = new TaskBudget(kind, name, limits, options.notify, options.now ?? Date.now);
  const chain = [...currentTasks(), task];
  // Not unref'd and always cleared: nothing waits on it, it only marks the task.
  const timer = setTimeout(() => {
    if (task.hit === undefined) {
      task.stop('minutes', minutes(limits.wallMs) + ' passed');
      try {
        options.onTimeUp?.(task);
      } catch {
        // best effort
      }
    }
  }, Math.max(1, limits.wallMs));
  try {
    return await storage.run(chain, () => fn(task));
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// The provider wrapper
// ---------------------------------------------------------------------------

const LIMITED = Symbol('vigyl.limitedProvider');
let prices: Record<string, number> = {};

/** llm.budget.prices, so per-task dollars use the same estimates as the monthly ledger. */
export function configureTaskPrices(next: Record<string, number> | undefined): void {
  prices = next ?? {};
}

/** Wrap a provider so every call is checked against, and counted for, the tasks it runs in. Idempotent. */
export function limitedProvider(inner: LlmProvider): LlmProvider {
  if ((inner as unknown as Record<symbol, unknown>)[LIMITED] === true) return inner;
  const wrapped: LlmProvider & { [LIMITED]: true } = {
    [LIMITED]: true,
    get name() {
      return inner.name;
    },
    get model() {
      return inner.model;
    },
    get local() {
      return inner.local;
    },
    async structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
      const tasks = currentTasks();
      if (tasks.length === 0) return inner.structured(req);
      for (const task of tasks) {
        const hit = task.check();
        if (hit !== undefined) throw new LimitExceededError(hit);
      }
      const result = await inner.structured(req);
      const usd = (Math.max(0, result.totalTokens) / 1_000_000) * priceFor(inner.name, inner.model, prices, inner.local === true).usdPerMillion;
      for (const task of tasks) {
        task.record(result.totalTokens, usd);
        // Mark the crossing now, so the person hears at once rather than at the next call.
        task.check();
      }
      return result;
    },
  };
  return wrapped;
}

/** One line for a result: what the task used. */
export function formatUsage(task: TaskBudget): string {
  return (
    task.usage.modelCalls + '/' + task.limits.modelCalls + ' model calls, ' + task.usage.tokens + '/' + task.limits.tokens +
    ' tokens, USD ' + task.usage.usd.toFixed(4) + '/' + task.limits.usd.toFixed(2) + ' (estimated)'
  );
}
