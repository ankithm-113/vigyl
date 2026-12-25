/**
 * Human-in-the-loop gate.
 *
 * Holds commands that need a person to say yes, and decides which ones those
 * are. Kept separate from daemon.ts because the policy question ("does this
 * need approval, and why?") and the storage question ("is this token still
 * valid, and is it yours?") are both things you want to reason about on their
 * own — and both are security-relevant.
 *
 * Design notes:
 *
 *   - The stored ParsedCommand is executed verbatim on approval. The build
 *     guide re-sent `originalMessage + ' --approved'` through the model, which
 *     asks it to parse a string no human wrote and trusts it to spot a magic
 *     suffix. Storing the command means what runs is exactly what the user was
 *     shown and agreed to.
 *   - Approval is required if EITHER the model flags it OR the operator's own
 *     keyword rules match. The model is being steered by the very message it
 *     is parsing, so it cannot be the only vote.
 *   - Tokens are single-use and time-boxed, and carry an owner, so one chat
 *     cannot approve another chat's command.
 */
import { randomUUID } from 'crypto';
import { logger } from './logger';
import { hiddenExecutionReasons, type SecurityLayer } from './security';
import type { ParsedCommand } from './supervisor';

/**
 * Who requested an approval: a Telegram chat id (a number), a WebSocket device
 * id (the bare id string), or a prefixed key ('slack:...', 'dashboard:local',
 * 'webhook:...'). Device ids cannot contain ':', so the kinds never collide.
 */
export type ApprovalOwner = string | number;

/** The owner prefix of a REST API key's requests (Month 9): 'api:<keyId>'. */
export const API_OWNER_PREFIX = 'api:';

/**
 * An API key has no person behind it, so it may never approve, not even its
 * own request: claim() refuses it before anything else. Its approvals go to
 * the machine owner as delegates (api-server.ts).
 */
export function isApiOwner(owner: ApprovalOwner | undefined): boolean {
  return typeof owner === 'string' && owner.startsWith(API_OWNER_PREFIX);
}

/**
 * Someone besides the requester who may approve or deny (Month 7: the device
 * on call). Checked when it acts, not only when the approval is made, so a
 * device removed from the team in the meantime cannot claim it.
 */
export interface ApprovalDelegate {
  owner: ApprovalOwner;
  /** False (or throwing) means this delegate may no longer act. */
  stillAllowed?: () => boolean;
}

/**
 * Who may claim an approval when the operator restricted it (Month 15: a
 * policy rule's approvers, policy.ts; a grant request, grants.ts). When set,
 * every claimer must pass it, the requester and delegates included, and
 * anyone who passes may claim, so an admin can approve a member's request.
 * Throwing counts as no.
 */
export type ApproverCheck = (claimer: ApprovalOwner | undefined) => boolean;

/**
 * Part 2 feature 93: an approval that needs two different people
 * (two-person.ts decides which ones). Set at create time and never removed,
 * so claim() can only finish it through the two-person path.
 */
export interface TwoPersonRequirement {
  /** The two-person rule that matched, for the record. */
  ruleId: string;
  /** Each approver must pass this as well (a role); throwing counts as no. */
  approverCheck?: ApproverCheck;
  /** The whole approval expires this long after the request. */
  timeoutMs: number;
  /**
   * Part 3 feature 139: 'step_up' when this requirement exists only because a
   * step-up rule asked for a second approver (step-up.ts). Only then may a
   * TOTP code stand in for the second person (factor 'either'); a two-person
   * rule of the operator's own is never replaced by a code.
   */
  source?: 'step_up';
}

/**
 * Part 3 feature 139: an approval that needs a stronger check than one tap.
 * Set at create time and never removed. 'totp': the claimer must send a valid
 * code for their own device; 'either': a code, or a second approver (the
 * two-person requirement made with it); 'second_approver': the two-person
 * path only.
 */
export interface StepUpRequirement {
  ruleId: string;
  factor: 'totp' | 'second_approver' | 'either';
  /** Checks (and uses up) a code for this claimer. False or throwing is no. */
  verifyTotp?: (claimer: ApprovalOwner, code: string) => boolean;
}

/** What a claimer sends besides their identity (part 3: a TOTP code from the app). */
export interface ClaimEvidence {
  totp?: string;
}

/** One of the two yeses: who and when. */
export interface ApprovalVote {
  by: ApprovalOwner;
  at: number;
}

export interface TwoPersonState {
  requirement: TwoPersonRequirement;
  /** Set by the first approval; the second must be someone else. */
  first?: ApprovalVote;
}

/**
 * What is waiting for a yes.
 *
 * Generic because Month 2 added a second thing that needs approval: an MCP
 * tool call, which has no shell command and must not be turned into one. The
 * expiry, single-use and ownership rules are identical for both and are
 * security-relevant, so they are shared rather than reimplemented.
 */
export interface PendingApproval<TSubject = ParsedCommand> {
  id: string;
  subject: TSubject;
  reasons: string[];
  requestedAt: number;
  expiresAt: number;
  owner?: ApprovalOwner;
  /** Others who may claim it; only meaningful when there is an owner. */
  delegates?: readonly ApprovalDelegate[];
  /** Month 15: when set, only a claimer who passes it may approve (see ApproverCheck). */
  approvers?: ApproverCheck;
  /** Feature 93: two different approvers are needed (see claimTwoPerson). */
  twoPerson?: TwoPersonState;
  /** Part 3 feature 139: a second factor is needed (see StepUpRequirement). */
  stepUp?: StepUpRequirement;
}

/**
 * 'partial': a two-person approval took its first yes and is still pending.
 * 'requester': the requester tried to approve a two-person approval.
 * 'same_approver': the first approver tried to give the second yes too.
 * Every caller that does not know these treats them as "not claimed".
 */
export type ClaimFailure = 'unknown' | 'expired' | 'wrong_owner' | 'partial' | 'requester' | 'same_approver' | 'step_up';

export type ClaimResult<TSubject = ParsedCommand> =
  | { ok: true; approval: PendingApproval<TSubject>; votes?: readonly ApprovalVote[]; stepUp?: 'totp' }
  | { ok: false; failure: ClaimFailure; first?: ApprovalVote };

function sameOwner(a: ApprovalOwner, b: ApprovalOwner): boolean {
  return String(a) === String(b);
}

function passes(check: ApproverCheck, claimer: ApprovalOwner | undefined): boolean {
  try {
    return check(claimer) === true;
  } catch {
    return false;
  }
}

/**
 * Decide whether a command needs a human, and say why.
 *
 * The reasons are shown to the user, so they are phrased for reading rather
 * than for logs.
 */
export function approvalReasons(
  parsed: ParsedCommand,
  triggers: readonly string[],
  security: SecurityLayer,
): string[] {
  const reasons: string[] = [];

  if (parsed.requiresApproval) reasons.push('the model flagged this as needing approval');
  if (parsed.isDestructive) reasons.push('the action is destructive');

  // Independent of the model's own judgement: it can be talked out of setting
  // requiresApproval by the message it is parsing, so the operator's rules
  // get their own vote against the command text.
  const subject = `${parsed.command} ${parsed.action} ${parsed.target}`;
  for (const trigger of triggers) {
    if (security.requiresApproval(subject, [trigger])) {
      reasons.push(`it matches the "${trigger}" approval rule`);
    }
  }

  // Part 3 red team: a model talked into hiding a command (base64 into sh)
  // still cannot run it unseen. Independent of the model's own flags.
  reasons.push(...hiddenExecutionReasons(parsed.command));

  return reasons;
}

/** Time-boxed, single-use, owner-scoped store of commands awaiting a yes. */
export class ApprovalStore<TSubject = ParsedCommand> {
  private readonly pending = new Map<string, PendingApproval<TSubject>>();
  private readonly timeoutMs: number;
  private readonly describe: (subject: TSubject) => string;

  constructor(timeoutSeconds: number, describe?: (subject: TSubject) => string) {
    this.timeoutMs = Math.max(0, timeoutSeconds) * 1000;
    this.describe =
      describe ?? ((subject) => (subject as unknown as ParsedCommand)?.command ?? 'unknown');
  }

  get size(): number {
    this.expire();
    return this.pending.size;
  }

  create(
    subject: TSubject,
    reasons: string[],
    owner?: ApprovalOwner,
    delegates: readonly ApprovalDelegate[] = [],
    approvers?: ApproverCheck,
    twoPerson?: TwoPersonRequirement,
    stepUp?: StepUpRequirement,
  ): PendingApproval<TSubject> {
    this.expire();

    const now = Date.now();
    // A delegate without an owner would mean nothing: an ownerless approval is
    // already claimable by any caller, so delegates are kept only with one.
    const others = owner === undefined ? [] : delegates.filter((d) => d.owner !== owner);
    const approval: PendingApproval<TSubject> = {
      id: randomUUID(),
      subject,
      reasons,
      requestedAt: now,
      // Two people need longer than one; their own window replaces the store's.
      expiresAt: now + (twoPerson === undefined ? this.timeoutMs : Math.max(0, twoPerson.timeoutMs)),
      ...(owner === undefined ? {} : { owner }),
      ...(others.length === 0 ? {} : { delegates: others.map((d) => ({ ...d })) }),
      ...(approvers === undefined ? {} : { approvers }),
      ...(twoPerson === undefined ? {} : { twoPerson: { requirement: { ...twoPerson } } }),
      ...(stepUp === undefined ? {} : { stepUp: { ...stepUp } }),
    };

    this.pending.set(approval.id, approval);
    logger.info('Approval requested', {
      approvalId: approval.id,
      command: this.describe(subject),
      reasons,
      expiresAt: new Date(approval.expiresAt).toISOString(),
    });
    return approval;
  }

  /**
   * Take the approval out of the store, if the caller may have it.
   *
   * Removal is part of claiming: an approval token that survives its use can
   * be replayed to run a destructive command a second time.
   */
  claim(id: string, owner?: ApprovalOwner, evidence: ClaimEvidence = {}): ClaimResult<TSubject> {
    // Before the lookup, and without removing anything: a key that tries
    // leaves the approval pending for the person who can say yes.
    if (isApiOwner(owner)) {
      logger.warn('Approval claim by an API key refused', { approvalId: id, got: owner });
      return { ok: false, failure: 'wrong_owner' };
    }
    // Look this id up BEFORE sweeping expired entries. Sweeping first would
    // delete it and report 'unknown', so the user gets "expired or already
    // handled" and cannot tell whether their deploy ran. Checking its own
    // deadline first is what makes 'expired' reachable at all.
    const approval = this.pending.get(id);
    if (approval === undefined) {
      this.expire();
      return { ok: false, failure: 'unknown' };
    }

    if (approval.expiresAt <= Date.now()) {
      this.pending.delete(id);
      this.expire();
      return { ok: false, failure: 'expired' };
    }

    this.expire();

    const stepUp = approval.stepUp;
    // Part 3: with factor 'either', a valid code from someone who may act
    // finishes a two-person requirement that only step-up made. Nothing else
    // skips the two-person path.
    const totpInstead =
      stepUp !== undefined && stepUp.factor === 'either' && evidence.totp !== undefined &&
      (approval.twoPerson === undefined || approval.twoPerson.requirement.source === 'step_up');

    // Feature 93: never the single-approver rule below for these.
    if (approval.twoPerson !== undefined && !totpInstead) return this.claimTwoPerson(approval, approval.twoPerson, owner, evidence);

    const who = this.whoMayAct(approval, owner);
    if (who === 'nobody') {
      logger.warn('Approval claimed by a different owner', {
        approvalId: id,
        expected: approval.owner,
        got: owner,
      });
      return { ok: false, failure: 'wrong_owner' };
    }

    // Part 3 feature 139: checked after the claimer is known to be allowed,
    // so nobody else can spend the code; a refusal leaves the approval pending.
    let usedTotp = false;
    if (stepUp !== undefined && stepUp.factor !== 'second_approver') {
      if (!this.totpPasses(stepUp, owner, evidence)) {
        logger.warn('Approval refused: step-up code missing or wrong', { approvalId: id, rule: stepUp.ruleId, got: owner });
        return { ok: false, failure: 'step_up' };
      }
      usedTotp = true;
    } else if (stepUp !== undefined && approval.twoPerson === undefined) {
      // A second_approver step-up always comes with its two-person requirement;
      // without one, refuse rather than let one person through.
      return { ok: false, failure: 'step_up' };
    }

    // Deleted before returning, whoever claimed it: the requester and the
    // delegate race for one token, and the loser gets 'unknown'.
    this.pending.delete(id);
    logger.info('Approval granted', {
      approvalId: id,
      command: this.describe(approval.subject),
      ...(who === 'delegate' ? { by: 'delegate', delegate: owner } : {}),
      ...(usedTotp ? { stepUp: 'totp' } : {}),
    });
    return usedTotp ? { ok: true, approval, stepUp: 'totp' } : { ok: true, approval };
  }

  private totpPasses(stepUp: StepUpRequirement, owner: ApprovalOwner | undefined, evidence: ClaimEvidence): boolean {
    const code = evidence.totp;
    if (owner === undefined || code === undefined || stepUp.verifyTotp === undefined) return false;
    try {
      return stepUp.verifyTotp(owner, code) === true;
    } catch {
      return false;
    }
  }

  /**
   * One yes towards a two-person approval (feature 93). The approver must be
   * a named person, never the requester, never an API key (claim() refused
   * that already), and allowed to act: the rule's approverCheck when it has
   * one (that replaces the delegate rule, as a policy's approvers do), else
   * a delegate of the request; a policy's own approvers check always applies.
   * The first yes is recorded and the approval stays pending; the second,
   * from someone else, consumes it. A refused yes leaves it untouched.
   */
  private claimTwoPerson(
    approval: PendingApproval<TSubject>,
    state: TwoPersonState,
    owner: ApprovalOwner | undefined,
    evidence: ClaimEvidence = {},
  ): ClaimResult<TSubject> {
    const id = approval.id;
    const first = state.first === undefined ? undefined : { ...state.first };
    const refuse = (failure: ClaimFailure): ClaimResult<TSubject> => {
      logger.warn('Two-person approval refused', { approvalId: id, failure, got: owner });
      return first === undefined ? { ok: false, failure } : { ok: false, failure, first };
    };
    if (owner === undefined) return refuse('wrong_owner');
    if (approval.owner !== undefined && sameOwner(owner, approval.owner)) return refuse('requester');
    if (!this.mayGiveTwoPersonYes(approval, state, owner)) return refuse('wrong_owner');
    // Part 3: a 'totp' step-up on top of a two-person rule needs a code from each approver.
    if (approval.stepUp?.factor === 'totp' && !(state.first !== undefined && sameOwner(state.first.by, owner))) {
      if (!this.totpPasses(approval.stepUp, owner, evidence)) return refuse('step_up');
    }
    const vote: ApprovalVote = { by: owner, at: Date.now() };
    // A first approver who has lost the right to act since (removed from the
    // team, role lowered) no longer counts: this yes becomes the first one.
    if (state.first !== undefined && !sameOwner(state.first.by, owner) && !this.mayGiveTwoPersonYes(approval, state, state.first.by)) {
      logger.warn('Two-person approval: the first approver may no longer act; their yes is dropped', { approvalId: id, first: state.first.by });
      state.first = undefined;
    }
    if (state.first === undefined) {
      state.first = vote;
      logger.info('Two-person approval: first yes recorded', { approvalId: id, by: owner, rule: state.requirement.ruleId });
      return { ok: false, failure: 'partial', first: { ...vote } };
    }
    if (sameOwner(state.first.by, owner)) return refuse('same_approver');
    this.pending.delete(id);
    logger.info('Approval granted by two people', {
      approvalId: id,
      command: this.describe(approval.subject),
      first: state.first.by,
      second: owner,
    });
    return { ok: true, approval, votes: [{ ...state.first }, vote] };
  }

  private mayGiveTwoPersonYes(approval: PendingApproval<TSubject>, state: TwoPersonState, owner: ApprovalOwner): boolean {
    if (approval.approvers !== undefined && !passes(approval.approvers, owner)) return false;
    const check = state.requirement.approverCheck;
    if (check !== undefined) return passes(check, owner);
    if (approval.approvers !== undefined) return true;
    return this.whoMayActUnrestricted(approval, owner) !== 'nobody';
  }

  /** Discard without running. Returns false if it was not the caller's to deny. */
  deny(id: string, owner?: ApprovalOwner): boolean {
    this.expire();

    const approval = this.pending.get(id);
    if (approval === undefined) return false;
    // Discarding is safe, so the requester and delegates may always deny,
    // as may anyone the approver check would let approve.
    const who = this.whoMayActUnrestricted(approval, owner) !== 'nobody' ? 'owner' : this.whoMayAct(approval, owner);
    if (who === 'nobody') return false;

    this.pending.delete(id);
    logger.info('Approval denied', {
      approvalId: id,
      command: this.describe(approval.subject),
      ...(who === 'delegate' ? { by: 'delegate', delegate: owner } : {}),
    });
    return true;
  }

  /**
   * The requester, a delegate still allowed to act, or nobody. An approval
   * with no owner, or a caller that names none (a local caller), keeps the
   * old rule: anyone.
   */
  private whoMayAct(approval: PendingApproval<TSubject>, owner: ApprovalOwner | undefined): 'owner' | 'delegate' | 'nobody' {
    if (approval.approvers !== undefined) {
      // Replaces the requester-or-delegate rule: passing the check is what
      // lets anyone claim, and failing it stops even the requester.
      let passes = false;
      try {
        passes = approval.approvers(owner) === true;
      } catch {
        passes = false;
      }
      if (!passes) return 'nobody';
      return approval.owner !== undefined && owner === approval.owner ? 'owner' : 'delegate';
    }
    return this.whoMayActUnrestricted(approval, owner);
  }

  private whoMayActUnrestricted(approval: PendingApproval<TSubject>, owner: ApprovalOwner | undefined): 'owner' | 'delegate' | 'nobody' {
    if (approval.owner === undefined || owner === undefined || approval.owner === owner) return 'owner';
    for (const delegate of approval.delegates ?? []) {
      if (delegate.owner !== owner) continue;
      let allowed = false;
      try {
        allowed = delegate.stillAllowed === undefined ? true : delegate.stillAllowed() === true;
      } catch {
        allowed = false;
      }
      if (allowed) return 'delegate';
    }
    return 'nobody';
  }

  /** Everything still pending, oldest first, without consuming (for a shift handover). */
  list(): PendingApproval<TSubject>[] {
    this.expire();
    return [...this.pending.values()].sort((a, b) => a.requestedAt - b.requestedAt);
  }

  /** Look without consuming. */
  peek(id: string): PendingApproval<TSubject> | undefined {
    this.expire();
    return this.pending.get(id);
  }

  /** Drop everything — called on daemon shutdown. Returns how many were lost. */
  clear(): number {
    const count = this.pending.size;
    this.pending.clear();
    return count;
  }

  private expire(): void {
    const now = Date.now();
    for (const [id, approval] of this.pending) {
      if (approval.expiresAt <= now) {
        this.pending.delete(id);
        logger.info('Approval expired', { approvalId: id, command: this.describe(approval.subject) });
      }
    }
  }
}
