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
import type { SecurityLayer } from './security';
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
}

export type ClaimFailure = 'unknown' | 'expired' | 'wrong_owner';

export type ClaimResult<TSubject = ParsedCommand> =
  | { ok: true; approval: PendingApproval<TSubject> }
  | { ok: false; failure: ClaimFailure };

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
      expiresAt: now + this.timeoutMs,
      ...(owner === undefined ? {} : { owner }),
      ...(others.length === 0 ? {} : { delegates: others.map((d) => ({ ...d })) }),
      ...(approvers === undefined ? {} : { approvers }),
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
  claim(id: string, owner?: ApprovalOwner): ClaimResult<TSubject> {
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

    const who = this.whoMayAct(approval, owner);
    if (who === 'nobody') {
      logger.warn('Approval claimed by a different owner', {
        approvalId: id,
        expected: approval.owner,
        got: owner,
      });
      return { ok: false, failure: 'wrong_owner' };
    }

    // Deleted before returning, whoever claimed it: the requester and the
    // delegate race for one token, and the loser gets 'unknown'.
    this.pending.delete(id);
    logger.info('Approval granted', {
      approvalId: id,
      command: this.describe(approval.subject),
      ...(who === 'delegate' ? { by: 'delegate', delegate: owner } : {}),
    });
    return { ok: true, approval };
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
