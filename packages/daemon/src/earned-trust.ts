/**
 * Earned trust (part 3, feature 169; correction X-7).
 *
 * Per service and action type, outcomes are kept: a success, a rollback, a failure of the action,
 * or an incident opened on the service within the window after it. Then:
 *
 *   - After N successes in a row (default 10) with no rollback, failure or incident since the last
 *     level change, earned trust PROPOSES raising the level by one: a pending change with the
 *     evidence, which an admin approves like any other raise (AutonomyStore.approve). It never
 *     applies a raise itself; there is no code path here that does.
 *   - One bad outcome LOWERS the level by one at once, automatically, with an alert. Lowering
 *     only restricts, so it needs nobody.
 *
 * Reads and destructive actions are not tracked: neither ever has a level above L1.
 */
import {
  AUTONOMY_LEVELS,
  NEVER_AUTONOMOUS,
  type ActionType,
  type AutonomyLevel,
  type AutonomyStore,
  type OutcomeKind,
  type PendingChange,
  type TrustEvidence,
} from './autonomy';

export const DEFAULT_SUCCESSES_TO_PROPOSE = 10;
export const DEFAULT_WINDOW_MINUTES = 60;
export const EARNED_TRUST_ACTOR = 'earned-trust';

export interface EarnedTrustSettings {
  successes_to_propose: number;
  window_minutes: number;
}

export interface EarnedTrustOptions {
  store: AutonomyStore;
  settings?: Partial<EarnedTrustSettings>;
  /** A lowered level: a warning alert, never a page. */
  alert(title: string, text: string): void;
  /** A raise proposal: the message carries the evidence and the change id an admin approves. */
  propose(title: string, text: string, change: PendingChange): void;
  now?: () => number;
}

export type TrustEvent =
  | { kind: 'recorded' }
  | { kind: 'proposed'; change: PendingChange }
  | { kind: 'lowered'; from: AutonomyLevel; to: AutonomyLevel }
  | { kind: 'ignored'; reason: string };

const BAD: ReadonlySet<OutcomeKind> = new Set<OutcomeKind>(['rollback', 'failure', 'incident']);

export class EarnedTrust {
  private readonly store: AutonomyStore;
  private readonly settings: EarnedTrustSettings;
  private readonly now: () => number;

  constructor(private readonly options: EarnedTrustOptions) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.settings = {
      successes_to_propose: Math.max(1, Math.floor(options.settings?.successes_to_propose ?? DEFAULT_SUCCESSES_TO_PROPOSE)),
      window_minutes: Math.max(1, Math.floor(options.settings?.window_minutes ?? DEFAULT_WINDOW_MINUTES)),
    };
  }

  /** Successes since the last bad outcome or level change, and the refs that make them up. */
  evidence(service: string, action: ActionType): TrustEvidence {
    const entry = this.store.levels().find((candidate) => candidate.service === service && candidate.action === action);
    const changedAt = entry === undefined ? 0 : Date.parse(entry.set_at);
    let since = changedAt;
    const outcomes = this.store.outcomes().filter((outcome) => outcome.service === service && outcome.action === action);
    for (const outcome of outcomes) {
      const at = Date.parse(outcome.at);
      if (BAD.has(outcome.kind) && at >= since) since = at + 1;
    }
    const after = outcomes.filter((outcome) => Date.parse(outcome.at) >= since);
    const successes = after.filter((outcome) => outcome.kind === 'success');
    return {
      successes: successes.length,
      rollbacks: after.filter((outcome) => outcome.kind === 'rollback').length,
      failures: after.filter((outcome) => outcome.kind === 'failure' || outcome.kind === 'incident').length,
      since: new Date(since === 0 ? (Date.parse(outcomes[0]?.at ?? '') || this.now()) : since).toISOString(),
      refs: successes.slice(-20).map((outcome) => outcome.ref ?? outcome.at),
    };
  }

  /** A write finished well. May propose a raise; never applies one. */
  success(service: string, action: ActionType, ref?: string): TrustEvent {
    if (NEVER_AUTONOMOUS.has(action)) return { kind: 'ignored', reason: 'not tracked: ' + action };
    this.store.recordOutcome({ service, action, at: new Date(this.now()).toISOString(), kind: 'success', ...(ref === undefined ? {} : { ref: ref.slice(0, 200) }) });
    const level = this.store.levelOf(service, action);
    // L0 is a person's choice to keep Vigyl out; L4 is the top.
    if (level < 1 || level >= 4) return { kind: 'recorded' };
    if (this.store.pending().some((change) => change.service === service && change.action === action)) return { kind: 'recorded' };
    const evidence = this.evidence(service, action);
    if (evidence.successes < this.settings.successes_to_propose || evidence.rollbacks > 0 || evidence.failures > 0) return { kind: 'recorded' };
    const to = (level + 1) as AutonomyLevel;
    if (!(AUTONOMY_LEVELS as readonly number[]).includes(to)) return { kind: 'recorded' };
    const result = this.store.request({ service, action, level: to, by: EARNED_TRUST_ACTOR, source: 'earned_trust', evidence });
    if (result.status !== 'pending') return { kind: 'recorded' };
    const NL = String.fromCharCode(10);
    const text = [
      'Earned trust proposes raising ' + service + ' / ' + action + ' from L' + level + ' to L' + to + '.',
      'Evidence: ' + evidence.successes + ' successes in a row since ' + evidence.since + ', no rollbacks, no failures, no incidents.',
      'Recent: ' + evidence.refs.slice(-5).join(', '),
      'Nothing changes unless an admin approves: /autonomy approve ' + result.change.id + ' (or /autonomy deny ' + result.change.id + ').',
    ].join(NL);
    this.options.propose('Autonomy raise proposed: ' + service + ' / ' + action, text, result.change);
    return { kind: 'proposed', change: result.change };
  }

  /** A rollback, a failure of the action, or an incident it caused: lower one level now. */
  bad(service: string, action: ActionType, kind: 'rollback' | 'failure' | 'incident', ref?: string): TrustEvent {
    if (NEVER_AUTONOMOUS.has(action)) return { kind: 'ignored', reason: 'not tracked: ' + action };
    this.store.recordOutcome({ service, action, at: new Date(this.now()).toISOString(), kind, ...(ref === undefined ? {} : { ref: ref.slice(0, 200) }) });
    const from = this.store.levelOf(service, action);
    const lowered = this.store.lowerOneStep(service, action, EARNED_TRUST_ACTOR, 'one bad outcome: ' + kind + (ref === undefined ? '' : ' (' + ref + ')'));
    if (lowered === undefined) return { kind: 'recorded' };
    this.options.alert(
      'Autonomy lowered: ' + service + ' / ' + action,
      'One bad outcome (' + kind + (ref === undefined ? '' : ', ' + ref) + ') lowered ' + service + ' / ' + action + ' from L' + from + ' to L' + lowered.level + '. Raising it again needs an admin.',
    );
    return { kind: 'lowered', from, to: lowered.level };
  }

  /**
   * An incident opened on a service: every action type that ran on it (autonomously or approved,
   * recorded as an outcome) within the window before counts as a bad outcome, once each.
   */
  incident(service: string, at: number, ref: string): TrustEvent[] {
    const windowStart = at - this.settings.window_minutes * 60_000;
    const actions = new Set<ActionType>();
    for (const outcome of this.store.outcomes()) {
      const when = Date.parse(outcome.at);
      if (outcome.service === service && outcome.kind === 'success' && when >= windowStart && when <= at) actions.add(outcome.action);
    }
    return [...actions].map((action) => this.bad(service, action, 'incident', ref));
  }

  /** A rollback of a deploy on a service: the deploy action type there is lowered. */
  rollback(service: string, ref?: string): TrustEvent {
    return this.bad(service, 'deploy', 'rollback', ref);
  }
}
