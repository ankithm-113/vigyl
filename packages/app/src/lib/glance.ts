import type { StatusSnapshot } from './deviceStatus';

/**
 * Part 3, feature 166: glanceable surfaces. A watch face, a car screen or a
 * glance at the lock screen gets ONE status line and ONE safe action, so it
 * takes two seconds to know whether something needs you.
 *
 *   - The line: health, and how many things wait on you ("Up · 2 need you",
 *     "Unreachable", "Up · all clear"). No command text, no output, no alert
 *     text, no approval details: the same rule as the widget record.
 *   - The action: Refresh, which only asks the server for its alerts again.
 *     There is no Approve, Deny, Send or Run on a glance surface, and the
 *     router (notificationActions.ts) turns any tap on one into a refresh or
 *     nothing. Nothing changes state from a car or a watch.
 *
 * Android Auto: expo-notifications (SDK 58) has no MessagingStyle or
 * CarExtender option, so the glance notification is a plain low-importance
 * notification whose content is car-safe (one line, one read-only action);
 * Android Auto shows it only if the system bridges it. See docs/GLANCEABLE.md.
 */

export const GLANCE_CATEGORY = 'vigyl.glance';
export const ACTION_GLANCE_REFRESH = 'vigyl.glance.refresh';
export const GLANCE_DATA = Object.freeze({ vigyl: 'glance' as const });
export const MAX_GLANCE_CHARS = 40;

/** The one action a glance surface carries. Read-only by construction. */
export const GLANCE_ACTIONS: ReadonlyArray<{ identifier: string; buttonTitle: string; options: { opensAppToForeground: boolean } }> = Object.freeze([
  { identifier: ACTION_GLANCE_REFRESH, buttonTitle: 'Refresh', options: { opensAppToForeground: false } },
]);

const HEALTH: Readonly<Record<StatusSnapshot['health'], string>> = {
  up: 'Up',
  degraded: 'Degraded',
  unreachable: 'Unreachable',
  none: 'No server',
};

/** One line, at most MAX_GLANCE_CHARS. `waiting` is the inbox count (null when unknown). */
export function glanceLine(snapshot: StatusSnapshot, waiting: number | null): string {
  const health = HEALTH[snapshot.health];
  if (snapshot.health === 'none' || snapshot.health === 'unreachable') return health;
  const parts = [health];
  if (snapshot.deploy.active) parts.push('deploying');
  if (waiting !== null && Number.isFinite(waiting)) parts.push(waiting <= 0 ? 'all clear' : Math.min(99, Math.floor(waiting)) + ' need you');
  const line = parts.join(' · ');
  return line.length > MAX_GLANCE_CHARS ? line.slice(0, MAX_GLANCE_CHARS) : line;
}

/** What a tap on a glance surface may do: refresh, or nothing. */
export type GlanceIntent = { kind: 'refresh' } | null;

export function glanceIntent(actionIdentifier: unknown): GlanceIntent {
  return actionIdentifier === ACTION_GLANCE_REFRESH ? { kind: 'refresh' } : null;
}
