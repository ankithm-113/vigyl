/**
 * Part 3 feature 168: the autonomy levels, read-only, on the server screen.
 *
 * The /server reply is validated with an exact key set (serverInfo.ts), so a
 * new key there would make older apps refuse the whole reply. The daemon has
 * no machine-readable autonomy field, so the app asks `/autonomy` (a
 * tool_result: no model call, not charged) and reads its text. Only a daemon
 * from 2.0.0 knows /autonomy: an older one would hand the text to the model
 * and count it, so it is never asked.
 *
 * Raising a level stays a chat or CLI admin action with step-up; nothing here
 * sends anything but the read.
 *
 * Pure, so it runs under node:test.
 */

export const AUTONOMY_COMMAND = '/autonomy';
const NL = String.fromCharCode(10);
const VERSION = new RegExp('^([0-9]{1,4})[.]([0-9]{1,5})[.]([0-9]{1,6})');
const ENTRY = new RegExp('^- ([a-z0-9][a-z0-9._/-]{0,63}) / ([a-z_]{1,32}): (L[0-4]) ([^()]{1,60}) [(](manual|earned_trust|lowered) by ([^()]{1,100})[)]$');
const DEFAULT_LINE = new RegExp('^Autonomy: everything is (L[0-4]) ([^.]{1,60}) unless listed[.]');
const PENDING = new RegExp('^Pending ([A-Za-z0-9_-]{1,64}): ');
export const MAX_AUTONOMY_ENTRIES = 50;

/** What the server screen may ask. Read-only. */
export interface AutonomyActions {
  /** Null when this daemon version does not know /autonomy (it is then not asked). */
  autonomy(version: string): Promise<AutonomySummary | null>;
}

export interface AutonomyEntry {
  service: string;
  action: string;
  level: string;
  name: string;
  via: 'manual' | 'earned_trust' | 'lowered';
}

export interface AutonomySummary {
  /** "L1 suggest": what everything not listed is at. */
  defaultLevel: string;
  entries: AutonomyEntry[];
  /** Raises waiting for an admin (shown as a count; approving is not done here). */
  pending: number;
  /** autonomy.json could not be read on the server, so everything is L1. */
  invalid: boolean;
}

/** Whether this daemon version answers /autonomy (2.0.0 and later). */
export function supportsAutonomy(version: string): boolean {
  const match = VERSION.exec(typeof version === 'string' ? version : '');
  return match !== null && Number(match[1]) >= 2;
}

/** The /autonomy reply's data, or null when it is not one. */
export function parseAutonomyReply(event: { type: string; payload: { message?: unknown; data?: unknown } }): AutonomySummary | null {
  if (event.type !== 'success') return null;
  const data = event.payload.data as { status?: unknown; tool?: unknown; text?: unknown } | undefined;
  if (data?.status !== 'tool_result' || data.tool !== 'autonomy' || typeof data.text !== 'string') return null;
  const lines = data.text.split(NL);
  const head = DEFAULT_LINE.exec(lines[0] ?? '');
  if (head === null) return null;
  const summary: AutonomySummary = { defaultLevel: head[1] + ' ' + head[2], entries: [], pending: 0, invalid: false };
  for (const line of lines.slice(1)) {
    if (line.startsWith('autonomy.json is invalid')) {
      summary.invalid = true;
      continue;
    }
    if (PENDING.test(line)) {
      summary.pending += 1;
      continue;
    }
    const match = ENTRY.exec(line);
    if (match === null || summary.entries.length >= MAX_AUTONOMY_ENTRIES) continue;
    const [, service = '', action = '', level = '', name = '', via] = match;
    summary.entries.push({ service, action, level, name: name.trim(), via: via as AutonomyEntry['via'] });
  }
  return summary;
}
