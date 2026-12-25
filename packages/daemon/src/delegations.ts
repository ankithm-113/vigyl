/**
 * Delegation contracts (part 3, feature 134). Every A2A call out (a2a-client.ts)
 * and every hand-off to a coding agent (handoff.ts) carries one:
 *
 *   { task, allowed skills, time limit, cost cap }
 *
 * stored in <workspace>/.vigyl/delegations.json (owner-only) with an id
 * (dl_ + 12 hex), audited at every step ('delegation', detail.step), and
 * cancellable with `vigyl delegations cancel <id>`.
 *
 * Enforced on Vigyl's side, never trusted to the other agent:
 *   - time limit: past expiresAt the delegation is expired; checkActive()
 *     says stop, so a poller stops polling and nothing more is accepted.
 *   - allowed skills: a result that names a skill outside the list is
 *     flagged and the delegation stops (flagged), its result is not used.
 *   - cost cap: checked whenever the remote reports a cost; over the cap is
 *     flagged and stopped the same way.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { audit as writeAudit, type AuditInput } from './audit-log';
import { writeFileAtomic } from './incidents';

export const DELEGATIONS_FILENAME = 'delegations.json';
export const DELEGATION_ID_PATTERN = new RegExp('^dl_[0-9a-f]{12}$');
export const MIN_DELEGATION_MINUTES = 1;
export const MAX_DELEGATION_MINUTES = 7 * 24 * 60;
export const DEFAULT_DELEGATION_MINUTES = 30;
export const MAX_DELEGATION_TASK_CHARS = 2000;
export const MAX_COST_CAP_USD = 10_000;
/** Finished delegations kept in the file. */
const KEEP_FINISHED = 200;

export const DELEGATION_KINDS = ['a2a', 'handoff'] as const;
export type DelegationKind = (typeof DELEGATION_KINDS)[number];

export const DELEGATION_STATES = ['active', 'completed', 'failed', 'expired', 'cancelled', 'flagged'] as const;
export type DelegationState = (typeof DELEGATION_STATES)[number];

const ContractSchema = z.object({
  task: z.string().min(1).max(MAX_DELEGATION_TASK_CHARS),
  allowedSkills: z.array(z.string().min(1).max(128)).min(1).max(50),
  timeLimitMinutes: z.number().int().min(MIN_DELEGATION_MINUTES).max(MAX_DELEGATION_MINUTES),
  costCapUsd: z.number().min(0).max(MAX_COST_CAP_USD).optional(),
}).strict();
export type DelegationContract = z.infer<typeof ContractSchema>;

const DelegationSchema = z.object({
  id: z.string().regex(DELEGATION_ID_PATTERN),
  kind: z.enum(DELEGATION_KINDS),
  /** The peer: an agent card URL, or a repo / local file for a hand-off. */
  target: z.string().max(512),
  contract: ContractSchema,
  createdAt: z.string(),
  expiresAt: z.string(),
  state: z.enum(DELEGATION_STATES),
  createdBy: z.string().max(200),
  /** The remote's own id for the work: an A2A task id, an issue number. */
  remoteId: z.string().max(256).optional(),
  costUsd: z.number().optional(),
  flags: z.array(z.string().max(300)).max(20),
  finishedAt: z.string().optional(),
  note: z.string().max(500).optional(),
});
export type Delegation = z.infer<typeof DelegationSchema>;

export class DelegationError extends Error {}

export function validateContract(input: unknown): DelegationContract {
  const parsed = ContractSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new DelegationError('Invalid delegation contract: ' + (issue === undefined ? 'unknown problem' : issue.path.join('.') + ' ' + issue.message));
  }
  return parsed.data;
}

/** What a caller is told after recording a result or a cost. */
export type DelegationCheck = { ok: true; delegation: Delegation } | { ok: false; delegation: Delegation | undefined; reason: string };

export interface DelegationStoreOptions {
  /** The workspace's .vigyl. */
  stateDir: string;
  now?: () => Date;
  audit?: (input: AuditInput) => void;
}

export class DelegationStore {
  readonly file: string;
  private readonly now: () => Date;
  private readonly auditFn: (input: AuditInput) => void;

  constructor(private readonly options: DelegationStoreOptions) {
    this.file = path.join(options.stateDir, DELEGATIONS_FILENAME);
    this.now = options.now ?? (() => new Date());
    this.auditFn = options.audit ?? ((input) => writeAudit(options.stateDir, input));
  }

  private load(): Delegation[] {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed)) return [];
      const out: Delegation[] = [];
      for (const entry of parsed) {
        const ok = DelegationSchema.safeParse(entry);
        if (ok.success) out.push(ok.data);
      }
      return out;
    } catch {
      return [];
    }
  }

  private save(list: Delegation[]): void {
    const active = list.filter((d) => d.state === 'active');
    const finished = list.filter((d) => d.state !== 'active').slice(-KEEP_FINISHED);
    writeFileAtomic(this.file, JSON.stringify([...finished, ...active], null, 2));
  }

  private audit(step: string, delegation: Delegation, actor: string, outcome: AuditInput['outcome'], extra: Record<string, unknown> = {}): void {
    try {
      this.auditFn({
        type: 'delegation',
        actor,
        target: delegation.id,
        outcome,
        detail: {
          step,
          kind: delegation.kind,
          peer: delegation.target.slice(0, 200),
          state: delegation.state,
          allowedSkills: delegation.contract.allowedSkills,
          timeLimitMinutes: delegation.contract.timeLimitMinutes,
          ...(delegation.contract.costCapUsd === undefined ? {} : { costCapUsd: delegation.contract.costCapUsd }),
          ...extra,
        },
      });
    } catch {
      // The audit log never decides whether a delegation runs.
    }
  }

  /** A delegation past its time limit is expired, whatever the file says. Writes the change. */
  private settle(list: Delegation[]): boolean {
    const now = this.now();
    let changed = false;
    for (const d of list) {
      if (d.state === 'active' && Date.parse(d.expiresAt) <= now.getTime()) {
        d.state = 'expired';
        d.finishedAt = now.toISOString();
        changed = true;
        this.audit('expired', d, 'system', 'failure');
      }
    }
    return changed;
  }

  create(kind: DelegationKind, target: string, contractInput: unknown, createdBy: string): Delegation {
    const contract = validateContract(contractInput);
    const now = this.now();
    const delegation: Delegation = {
      id: 'dl_' + randomBytes(6).toString('hex'),
      kind,
      target: target.slice(0, 512),
      contract,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + contract.timeLimitMinutes * 60_000).toISOString(),
      state: 'active',
      createdBy: createdBy.slice(0, 200),
      flags: [],
    };
    const list = this.load();
    this.settle(list);
    list.push(delegation);
    this.save(list);
    this.audit('created', delegation, delegation.createdBy, 'success', { task: contract.task.slice(0, 300) });
    return delegation;
  }

  list(): Delegation[] {
    const list = this.load();
    if (this.settle(list)) this.save(list);
    return list;
  }

  get(id: string): Delegation | undefined {
    return this.list().find((d) => d.id === id);
  }

  private update(id: string, change: (d: Delegation) => void): Delegation | undefined {
    const list = this.load();
    this.settle(list);
    const found = list.find((d) => d.id === id);
    if (found !== undefined) change(found);
    this.save(list);
    return found;
  }

  /** Whether work under this delegation may go on. Expired, cancelled, flagged or finished: no. */
  checkActive(id: string): DelegationCheck {
    const delegation = this.get(id);
    if (delegation === undefined) return { ok: false, delegation, reason: 'no such delegation' };
    if (delegation.state !== 'active') return { ok: false, delegation, reason: 'the delegation is ' + delegation.state };
    return { ok: true, delegation };
  }

  setRemoteId(id: string, remoteId: string): void {
    this.update(id, (d) => {
      d.remoteId = remoteId.slice(0, 256);
    });
  }

  cancel(id: string, by: string): Delegation {
    if (!DELEGATION_ID_PATTERN.test(id)) throw new DelegationError('A delegation id looks like dl_ and 12 hex characters.');
    const current = this.get(id);
    if (current === undefined) throw new DelegationError('No delegation ' + id + '.');
    if (current.state !== 'active') throw new DelegationError(id + ' is already ' + current.state + '.');
    const changed = this.update(id, (d) => {
      d.state = 'cancelled';
      d.finishedAt = this.now().toISOString();
    }) as Delegation;
    this.audit('cancelled', changed, by, 'success');
    return changed;
  }

  /** A skill the remote reports having used. Outside the contract: flagged and stopped. */
  checkSkill(id: string, skill: string): DelegationCheck {
    const active = this.checkActive(id);
    if (!active.ok) return active;
    if (active.delegation.contract.allowedSkills.includes(skill)) return active;
    return this.flag(id, 'the result came from skill "' + skill.slice(0, 64) + '", which the contract does not allow');
  }

  /** A cost the remote reports. Over the cap: flagged and stopped. */
  recordCost(id: string, costUsd: number): DelegationCheck {
    const active = this.checkActive(id);
    if (!active.ok) return active;
    if (!Number.isFinite(costUsd) || costUsd < 0) return this.flag(id, 'the remote reported a cost that is not a number of dollars');
    this.update(id, (d) => {
      d.costUsd = costUsd;
    });
    const cap = active.delegation.contract.costCapUsd;
    if (cap !== undefined && costUsd > cap) return this.flag(id, 'the remote reported $' + costUsd.toFixed(2) + ', over the $' + cap.toFixed(2) + ' cap');
    return this.checkActive(id);
  }

  flag(id: string, reason: string): DelegationCheck {
    const changed = this.update(id, (d) => {
      if (d.state !== 'active') return;
      d.state = 'flagged';
      d.flags.push(reason.slice(0, 300));
      d.finishedAt = this.now().toISOString();
    });
    if (changed === undefined) return { ok: false, delegation: undefined, reason: 'no such delegation' };
    this.audit('flagged', changed, 'system', 'denied', { reason: reason.slice(0, 300) });
    return { ok: false, delegation: changed, reason };
  }

  finish(id: string, state: 'completed' | 'failed', note?: string): Delegation | undefined {
    const changed = this.update(id, (d) => {
      if (d.state !== 'active') return;
      d.state = state;
      d.finishedAt = this.now().toISOString();
      if (note !== undefined) d.note = note.slice(0, 500);
    });
    if (changed !== undefined && changed.state === state) this.audit(state, changed, 'system', state === 'completed' ? 'success' : 'failure');
    return changed;
  }
}

/** One line for `vigyl delegations list`. */
export function formatDelegation(d: Delegation): string {
  const cap = d.contract.costCapUsd === undefined ? '' : ', cap $' + d.contract.costCapUsd.toFixed(2);
  const flags = d.flags.length === 0 ? '' : ' [' + d.flags.join('; ') + ']';
  return d.id + '  ' + d.state.padEnd(9) + '  ' + d.kind.padEnd(7) + '  ' + d.target.slice(0, 60) +
    '  skills ' + d.contract.allowedSkills.join(',') + ', until ' + d.expiresAt + cap + flags;
}
