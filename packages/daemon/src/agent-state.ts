import { EventEmitter } from 'node:events';

/**
 * What each of the daemon's four agents is doing, for the app's Digital Twin
 * screen (Month 3 Days 8-9).
 *
 * The guide had every module call a global `wsServer?.broadcastAgentState()`,
 * tying the supervisor and executor to the WebSocket. Instead the daemon owns
 * one tracker, each module reports to it, and the WebSocket server only
 * listens. Telegram and the modules' own tests never see a socket.
 *
 * Every active state is set through `track()`, which resets in `finally`, so
 * a throw can never leave an agent shown as busy.
 */

export interface AgentState {
  supervisor: 'idle' | 'parsing' | 'routing';
  machinePeer: 'idle' | 'executing' | 'healing';
  monitor: 'idle' | 'watching' | 'classifying';
  mcpGuy: 'idle' | 'calling' | 'done';
}

export type AgentName = keyof AgentState;

export const IDLE_AGENT_STATE: Readonly<AgentState> = Object.freeze({
  supervisor: 'idle',
  machinePeer: 'idle',
  monitor: 'idle',
  mcpGuy: 'idle',
});

/** How long MCP Guy shows "done" before going back to idle. */
export const DONE_FLASH_MS = 1500;

/** What the WebSocket server needs: the state now, and to hear changes. */
export interface AgentStateSource {
  readonly state: Readonly<AgentState>;
  on(event: 'change', listener: (state: Readonly<AgentState>) => void): unknown;
  off(event: 'change', listener: (state: Readonly<AgentState>) => void): unknown;
}

/** Modules accept this optionally, so they work (and test) without one. */
export interface AgentStateReporter {
  set(patch: Partial<AgentState>): void;
  track<K extends AgentName, T>(agent: K, active: AgentState[K], work: () => T): T;
}

export class AgentStateTracker extends EventEmitter implements AgentStateSource, AgentStateReporter {
  private current: AgentState = { ...IDLE_AGENT_STATE };
  private doneTimer?: NodeJS.Timeout;
  private disposed = false;

  get state(): Readonly<AgentState> {
    return { ...this.current };
  }

  /** Apply a change. Emits 'change' only when something actually changed. */
  set(patch: Partial<AgentState>): void {
    if (this.disposed) return;
    let changed = false;
    const next = { ...this.current };
    for (const key of Object.keys(patch) as AgentName[]) {
      const value = patch[key];
      if (value !== undefined && next[key] !== value) {
        (next as Record<AgentName, string>)[key] = value;
        changed = true;
      }
    }
    if (!changed) return;
    this.current = next;
    this.emit('change', this.state);
  }

  /**
   * Show `agent` as `active` for the duration of `work`, and idle afterwards,
   * whether `work` returns, throws, resolves or rejects.
   */
  track<K extends AgentName, T>(agent: K, active: AgentState[K], work: () => T): T {
    if (agent === 'mcpGuy') this.cancelDoneFlash();
    this.set({ [agent]: active } as Partial<AgentState>);
    let result: T;
    try {
      result = work();
    } catch (error) {
      this.set({ [agent]: 'idle' } as Partial<AgentState>);
      throw error;
    }
    if (result instanceof Promise) {
      return result.then(
        (value) => {
          this.finish(agent, true);
          return value;
        },
        (error: unknown) => {
          this.finish(agent, false);
          throw error;
        },
      ) as T;
    }
    this.finish(agent, true);
    return result;
  }

  /** Every agent back to idle and the done flash cancelled; keeps working. */
  reset(): void {
    this.cancelDoneFlash();
    this.set({ ...IDLE_AGENT_STATE });
  }

  /** Back to idle, stop the done flash, and emit nothing more. */
  dispose(): void {
    this.cancelDoneFlash();
    this.current = { ...IDLE_AGENT_STATE };
    this.disposed = true;
    this.removeAllListeners();
  }

  private finish(agent: AgentName, ok: boolean): void {
    if (agent === 'mcpGuy' && ok) {
      // A tool call that finished shows "done" briefly, then idle.
      this.set({ mcpGuy: 'done' });
      this.doneTimer = setTimeout(() => {
        this.doneTimer = undefined;
        this.set({ mcpGuy: 'idle' });
      }, DONE_FLASH_MS);
      this.doneTimer.unref?.();
      return;
    }
    this.set({ [agent]: 'idle' } as Partial<AgentState>);
  }

  private cancelDoneFlash(): void {
    if (this.doneTimer) clearTimeout(this.doneTimer);
    this.doneTimer = undefined;
  }
}
