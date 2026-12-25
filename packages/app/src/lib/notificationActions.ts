/**
 * Notification actions: the Wear OS path (Month 14 feature 37).
 *
 * Android bridges a phone's notifications, with their action buttons, to a
 * paired Wear OS watch by itself. So the watch experience is two things here:
 *
 * - An approval notification with Deny and "Approve on phone". Both open the
 *   app on the phone. Approve never approves anything: it brings the approval
 *   up and starts the same biometric prompt the Approve button does
 *   (hooks/useBiometric.ts). Deny goes through the app's deny path, which
 *   sends the typed deny frame over the device's authenticated connection
 *   (HMAC over the device secret); with no such connection nothing is sent.
 * - The ongoing "Vigyl status" notification with up to three safe, read-only
 *   actions (part 2, feature 69, in place of a Quick Settings tile): refresh
 *   status, open the app, and run the allow-listed health check.
 *
 * A notification carries only what to act on (the daemon's approvalId),
 * never the device secret or anything that could authorize a decision.
 *
 * Pure: the notification API is passed in, so it runs under node:test.
 */

import { GLANCE_ACTIONS, GLANCE_CATEGORY, glanceIntent } from './glance';

export const APPROVAL_CATEGORY = 'vigyl.approval';
/** Part 3 (179): a purchase's notification. Deny only: a purchase is approved in the app, on its card. */
export const PURCHASE_CATEGORY = 'vigyl.approval.purchase';
export const STATUS_CATEGORY = 'vigyl.status';
export const ACTION_APPROVE = 'vigyl.approve';
export const ACTION_DENY = 'vigyl.deny';
export const ACTION_REFRESH = 'vigyl.refresh';
export const ACTION_OPEN = 'vigyl.open';
export const ACTION_HEALTH = 'vigyl.health';
/** expo-notifications' DEFAULT_ACTION_IDENTIFIER: the notification body was tapped. */
export const DEFAULT_ACTION = 'expo.modules.notifications.actions.DEFAULT';

/** A queued Deny (the app was opened cold, not yet connected) is given up after this. */
export const PENDING_DENY_MS = 2 * 60 * 1000;

export interface NotificationActionInput {
  identifier: string;
  buttonTitle: string;
  options?: { opensAppToForeground?: boolean; isAuthenticationRequired?: boolean; isDestructive?: boolean };
}

export interface CategoryApi {
  setNotificationCategoryAsync(identifier: string, actions: NotificationActionInput[]): Promise<unknown>;
}

export const CATEGORIES: readonly { identifier: string; actions: NotificationActionInput[] }[] = [
  {
    identifier: APPROVAL_CATEGORY,
    actions: [
      // Opening the app is what makes Deny use the device's own connection.
      { identifier: ACTION_DENY, buttonTitle: 'Deny', options: { opensAppToForeground: true, isAuthenticationRequired: true } },
      { identifier: ACTION_APPROVE, buttonTitle: 'Approve on phone', options: { opensAppToForeground: true, isAuthenticationRequired: true } },
    ],
  },
  {
    identifier: PURCHASE_CATEGORY,
    actions: [
      { identifier: ACTION_DENY, buttonTitle: 'Deny', options: { opensAppToForeground: true, isAuthenticationRequired: true } },
    ],
  },
  {
    identifier: STATUS_CATEGORY,
    // Read-only, all three. Health runs only the allow-listed /health check
    // (shortcuts.ts), so nothing on the lock screen can write or approve.
    actions: [
      { identifier: ACTION_REFRESH, buttonTitle: 'Refresh', options: { opensAppToForeground: true } },
      { identifier: ACTION_OPEN, buttonTitle: 'Open', options: { opensAppToForeground: true } },
      { identifier: ACTION_HEALTH, buttonTitle: 'Health', options: { opensAppToForeground: true } },
    ],
  },
  // Part 3 feature 166: a watch or a car gets one read-only action, Refresh.
  { identifier: GLANCE_CATEGORY, actions: GLANCE_ACTIONS.map(action => ({ ...action, options: { ...action.options } })) },
];

export async function registerCategories(api: CategoryApi): Promise<boolean> {
  try {
    for (const category of CATEGORIES) await api.setNotificationCategoryAsync(category.identifier, category.actions);
    return true;
  } catch {
    return false;
  }
}

const APPROVAL_ID = new RegExp('^[A-Za-z0-9_:.-]{1,128}$');

export function isApprovalId(value: unknown): value is string {
  return typeof value === 'string' && APPROVAL_ID.test(value);
}

/** The only data an approval notification carries; a purchase is marked so no action can confirm it. */
export function approvalData(approvalId: string, purchase = false): { vigyl: 'approval'; approvalId: string; purchase?: true } {
  return purchase ? { vigyl: 'approval', approvalId, purchase: true } : { vigyl: 'approval', approvalId };
}

export const STATUS_DATA = Object.freeze({ vigyl: 'status' as const });

export type ActionIntent =
  | { kind: 'approve'; approvalId: string }
  | { kind: 'deny'; approvalId: string }
  | { kind: 'open_approval'; approvalId: string }
  | { kind: 'refresh' }
  | { kind: 'open' }
  | { kind: 'check'; check: 'health' };

/** The parts of an expo-notifications response the router reads. */
export interface ActionResponse {
  actionIdentifier: string;
  notification: {
    date?: number;
    request: { identifier?: string | null; content: { data?: unknown } };
  };
}

export function parseResponse(response: unknown): ActionIntent | null {
  if (typeof response !== 'object' || response === null) return null;
  const { actionIdentifier, notification } = response as Partial<ActionResponse>;
  if (typeof actionIdentifier !== 'string') return null;
  const data = notification?.request?.content?.data;
  if (typeof data !== 'object' || data === null) return null;
  const record = data as Record<string, unknown>;
  if (record.vigyl === 'approval') {
    if (!isApprovalId(record.approvalId)) return null;
    const approvalId = record.approvalId;
    // Part 3 (179): a purchase is only opened, whatever the action says.
    if (actionIdentifier === ACTION_APPROVE) return record.purchase === true ? { kind: 'open_approval', approvalId } : { kind: 'approve', approvalId };
    if (actionIdentifier === ACTION_DENY) return { kind: 'deny', approvalId };
    if (actionIdentifier === DEFAULT_ACTION) return { kind: 'open_approval', approvalId };
    return null;
  }
  if (record.vigyl === 'glance') {
    // Refresh, or a tap that opens the app. Nothing else, whatever the action says.
    if (glanceIntent(actionIdentifier) !== null) return { kind: 'refresh' };
    if (actionIdentifier === DEFAULT_ACTION) return { kind: 'open' };
    return null;
  }
  if (record.vigyl === 'status') {
    if (actionIdentifier === ACTION_REFRESH) return { kind: 'refresh' };
    if (actionIdentifier === ACTION_OPEN || actionIdentifier === DEFAULT_ACTION) return { kind: 'open' };
    if (actionIdentifier === ACTION_HEALTH) return { kind: 'check', check: 'health' };
  }
  return null;
}

export interface PendingApproval {
  /** The command entry the approval belongs to (HomeActions.deny's first argument). */
  entryId: string;
  /** Part 3 (179): a purchase, never confirmed from a notification. */
  purchase?: boolean;
}

export interface ActionRouterDeps {
  /** An approval still awaiting a decision on this phone, or null. */
  findApproval(approvalId: string): PendingApproval | null;
  /** True only while the device's authenticated connection is up. */
  connected(): boolean;
  /** The app's existing deny path. False when nothing was sent. */
  deny(entryId: string, approvalId: string): boolean | void;
  /** Show this approval; with `confirm`, start the biometric prompt for it. */
  focusApproval(approvalId: string, confirm: boolean): void;
  /** Read-only: ask the server for its alerts and redraw the status. */
  refresh(): void;
  /** Part 2: run an allow-listed read-only check (the shortcut handler). */
  runCheck?(check: 'health'): void;
  now?: () => number;
}

export type ActionOutcome =
  | 'ignored'
  | 'duplicate'
  | 'opened'
  | 'opened_for_confirmation'
  | 'denied'
  | 'deny_queued'
  | 'refreshed'
  | 'checked';

function responseKey(response: unknown): string | null {
  const r = response as Partial<ActionResponse> | null;
  const id = r?.notification?.request?.identifier;
  if (typeof id !== 'string' || typeof r?.actionIdentifier !== 'string') return null;
  return id + '|' + r.actionIdentifier + '|' + String(r.notification?.date ?? '');
}

export function createActionRouter(deps: ActionRouterDeps) {
  const now = deps.now ?? Date.now;
  const handled = new Set<string>();
  const pendingDenies = new Map<string, number>();

  function tryDeny(approvalId: string): boolean {
    // No authenticated connection, no deny: the frame would have nowhere to go.
    if (!deps.connected()) return false;
    const approval = deps.findApproval(approvalId);
    if (!approval) return false;
    let sent: boolean | void;
    try {
      sent = deps.deny(approval.entryId, approvalId);
    } catch {
      sent = false;
    }
    if (sent === false) return false;
    pendingDenies.delete(approvalId);
    return true;
  }

  function handle(response: unknown): ActionOutcome {
    const key = responseKey(response);
    // The cold-start response and the listener can report the same tap.
    if (key !== null) {
      if (handled.has(key)) return 'duplicate';
      handled.add(key);
      if (handled.size > 100) {
        const oldest = handled.values().next();
        if (!oldest.done) handled.delete(oldest.value);
      }
    }
    const intent = parseResponse(response);
    if (!intent) return 'ignored';
    switch (intent.kind) {
      case 'approve':
        // Part 3 (179): a purchase this phone holds is only shown, with no prompt.
        if (deps.findApproval(intent.approvalId)?.purchase === true) {
          deps.focusApproval(intent.approvalId, false);
          return 'opened';
        }
        // Never a decision: the approval is shown and the biometric gate runs.
        deps.focusApproval(intent.approvalId, true);
        return 'opened_for_confirmation';
      case 'open_approval':
        deps.focusApproval(intent.approvalId, false);
        return 'opened';
      case 'deny':
        if (tryDeny(intent.approvalId)) return 'denied';
        // Opened cold: wait for the connection and the daemon's replay.
        pendingDenies.set(intent.approvalId, now());
        deps.focusApproval(intent.approvalId, false);
        return 'deny_queued';
      case 'refresh':
        deps.refresh();
        return 'refreshed';
      case 'check':
        deps.runCheck?.(intent.check);
        return 'checked';
      case 'open':
        return 'opened';
    }
  }

  /** Call when the connection or the approvals change: sends queued denies. */
  function retry(): number {
    let sent = 0;
    const at = now();
    for (const [approvalId, since] of [...pendingDenies]) {
      if (at - since > PENDING_DENY_MS) {
        pendingDenies.delete(approvalId);
        continue;
      }
      if (tryDeny(approvalId)) sent++;
    }
    return sent;
  }

  return { handle, retry, pending: () => [...pendingDenies.keys()] };
}

export type ActionRouter = ReturnType<typeof createActionRouter>;
