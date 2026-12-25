import { EventEmitter } from 'node:events';
import { logger } from './logger';

/**
 * What each of the daemon's four agents is doing, for the app's Digital Twin
 * screen (Month 3 Days 8-9).
 *
 * The guide had every module call a global `wsServer?.broadcastAgentState()`,
 * tying the supervisor and executor to the WebSocket. Instead the daemon owns
 * one tracker, each module reports to it, and the WebSocket server only
 * listens. Telegram and the modules' own tests never see a socket.
 *
 * Work overlaps: Telegram and a phone can each send a command, MCP calls can
 * run side by side, and a refused second run still has cleanup. So every piece
 * of work is its own activity with its own token (found in review: a single
 * "reset when done" let the first to finish idle an agent the other was still
 * using). An agent shows its newest unfinished activity, and is idle only when
 * none are left. A release ends only its own activity, and only once.
 */

export interface AgentState {
  supervisor: 'idle' | 'parsing' | 'routing';
  machinePeer: 'idle' | 'executing' | 'healing';
  monitor: 'idle' | 'watching' | 'classifying';
  mcpGuy: 'idle' | 'calling' | 'done';
}

export type AgentName = keyof AgentState;

/** A running MCP tool call and its last progress (mcp-progress.ts, part 3 feature 122). */
export type { McpProgressEntry } from './mcp-progress';
import type { McpProgressEntry } from './mcp-progress';

export const IDLE_AGENT_STATE: Readonly<AgentState> = Object.freeze({
  supervisor: 'idle',
  machinePeer: 'idle',
  monitor: 'idle',
  mcpGuy: 'idle',
});

/** How long MCP Guy shows "done" before going back to idle. */
export const DONE_FLASH_MS = 1500;

const AGENTS: readonly AgentName[] = ['supervisor', 'machinePeer', 'monitor', 'mcpGuy'];

/** What the WebSocket server needs: the state now, and to hear changes. */
export interface AgentStateSource {
  readonly state: Readonly<AgentState>;
  /** Long MCP calls still running, with their progress. Optional: older sources have none. */
  readonly mcpProgress?: readonly McpProgressEntry[];
  on(event: 'change', listener: (state: Readonly<AgentState>) => void): unknown;
  off(event: 'change', listener: (state: Readonly<AgentState>) => void): unknown;
}

export interface TrackOptions<T> {
  /**
   * Whether a value that resolved counts as success. MCP tools resolve with
   * `isError: true` on failure, which must not show as "done".
   */
  succeeded?: (value: T) => boolean;
}

/** Modules accept this optionally, so they work (and test) without one. */
export interface AgentStateReporter {
  /** Start an activity; the returned function ends it (idempotent). */
  begin<K extends AgentName>(agent: K, active: AgentState[K]): () => void;
  /** Show `active` for the duration of `work`, whatever way it ends. */
  track<K extends AgentName, T>(agent: K, active: AgentState[K], work: () => T, options?: TrackOptions<Awaited<T>>): T;
  /** The MCP calls running now (feature 122). Optional so fakes need not implement it. */
  reportMcpProgress?(entries: readonly McpProgressEntry[]): void;
}

export class AgentStateTracker extends EventEmitter implements AgentStateSource, AgentStateReporter {
  /** Outstanding activities per agent, oldest first. */
  private readonly activities: Record<AgentName, Map<number, string>> = {
    supervisor: new Map(),
    machinePeer: new Map(),
    monitor: new Map(),
    mcpGuy: new Map(),
  };
  /** What an agent shows when it has no activity (set() writes this). */
  private base: AgentState = { ...IDLE_AGENT_STATE };
  private shown: AgentState = { ...IDLE_AGENT_STATE };
  private nextToken = 0;
  /** Bumped by reset and dispose: releases from before are ignored. */
  private epoch = 0;
  private doneTimer?: NodeJS.Timeout;
  private disposed = false;
  private progressEntries: readonly McpProgressEntry[] = [];

  get state(): Readonly<AgentState> {
    return { ...this.shown };
  }

  /** The MCP calls running now, as last reported. A reconnecting phone gets these with the state. */
  get mcpProgress(): readonly McpProgressEntry[] {
    return this.progressEntries.map((entry) => ({ ...entry }));
  }

  /** Report the running MCP calls. Always tells listeners: progress moves while the state does not. */
  reportMcpProgress(entries: readonly McpProgressEntry[]): void {
    if (this.disposed) return;
    this.progressEntries = entries.map((entry) => ({ ...entry }));
    this.notify();
  }

  /**
   * Set what agents show when idle of activities. Used for ambient state and
   * by tests; work should use begin() or track().
   */
  set(patch: Partial<AgentState>): void {
    if (this.disposed) return;
    for (const agent of AGENTS) {
      const value = patch[agent];
      if (value !== undefined) (this.base as Record<AgentName, string>)[agent] = value;
    }
    this.publish();
  }

  begin<K extends AgentName>(agent: K, active: AgentState[K]): () => void {
    if (this.disposed) return () => undefined;
    if (agent === 'mcpGuy') this.cancelDoneFlash();
    const token = ++this.nextToken;
    const epoch = this.epoch;
    this.activities[agent].set(token, active);
    this.publish();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Ended by reset/dispose already: a late finish must change nothing.
      if (epoch !== this.epoch || !this.activities[agent].delete(token)) return;
      this.publish();
    };
  }

  track<K extends AgentName, T>(agent: K, active: AgentState[K], work: () => T, options: TrackOptions<Awaited<T>> = {}): T {
    const epoch = this.epoch;
    const release = this.begin(agent, active);
    let result: T;
    try {
      result = work();
    } catch (error) {
      release();
      throw error;
    }
    if (result instanceof Promise) {
      return result.then(
        (value: Awaited<T>) => {
          this.end(agent, release, epoch, options.succeeded ? options.succeeded(value) : true);
          return value;
        },
        (error: unknown) => {
          release();
          throw error;
        },
      ) as T;
    }
    this.end(agent, release, epoch, options.succeeded ? options.succeeded(result as Awaited<T>) : true);
    return result;
  }

  /** Every agent back to idle, all activities and the done flash cancelled; keeps working. */
  reset(): void {
    this.epoch++;
    this.cancelDoneFlash();
    for (const agent of AGENTS) this.activities[agent].clear();
    this.base = { ...IDLE_AGENT_STATE };
    this.publish();
  }

  /** As reset, and then nothing more is emitted or scheduled. */
  dispose(): void {
    // Listeners first: a disposed tracker says nothing more, not even idle.
    this.removeAllListeners();
    this.reset();
    this.disposed = true;
  }

  private end(agent: AgentName, release: () => void, epoch: number, ok: boolean): void {
    // MCP Guy shows "done" briefly, but only for a successful call that is the
    // last one running, and with a single timer however many calls overlapped.
    const flash = agent === 'mcpGuy' && ok && epoch === this.epoch && !this.disposed && this.activities.mcpGuy.size === 1;
    if (!flash) {
      release();
      return;
    }
    // "done" first, then the release: the screen goes calling -> done with no
    // idle flicker in between.
    if (this.doneTimer) clearTimeout(this.doneTimer);
    this.base = { ...this.base, mcpGuy: 'done' };
    release();
    const flashEpoch = this.epoch;
    this.doneTimer = setTimeout(() => {
      this.doneTimer = undefined;
      if (flashEpoch !== this.epoch || this.disposed || this.base.mcpGuy !== 'done') return;
      this.base = { ...this.base, mcpGuy: 'idle' };
      this.publish();
    }, DONE_FLASH_MS);
    this.doneTimer.unref?.();
  }

  private cancelDoneFlash(): void {
    if (this.doneTimer) clearTimeout(this.doneTimer);
    this.doneTimer = undefined;
    if (this.base.mcpGuy === 'done') this.base = { ...this.base, mcpGuy: 'idle' };
  }

  /** Recompute what is shown, and tell listeners if it changed. */
  private publish(): void {
    if (this.disposed) return;
    let changed = false;
    const next = { ...this.shown };
    for (const agent of AGENTS) {
      let value: string = this.base[agent];
      for (const active of this.activities[agent].values()) value = active; // newest wins
      if (next[agent] !== value) {
        (next as Record<AgentName, string>)[agent] = value;
        changed = true;
      }
    }
    if (!changed) return;
    this.shown = next;
    this.notify();
  }

  private notify(): void {
    const snapshot = this.state;
    // A listener that throws (a socket that died mid-send) must not break the
    // work being observed or leave an agent shown as busy.
    for (const listener of this.listeners('change')) {
      try {
        (listener as (state: Readonly<AgentState>) => void)(snapshot);
      } catch (error) {
        logger.warn('Agent state listener failed', { error: (error as Error).message });
      }
    }
  }
}
