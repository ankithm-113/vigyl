/**
 * What the connection controller asks the notifier to show (Days 19-20).
 *
 * The controller decides WHICH events notify and gives each a stable key; the
 * notifier (lib/notifications.ts) decides how they read and shows each key at
 * most once, so a reconnect or a replayed event never notifies twice.
 *
 * Keys: an approval by its daemon approvalId (the same approval reached twice
 * is one notification); an error or a heal by the request id it answered.
 */
export type NotifyEvent =
  /** Part 2: `server` (the display name) and `reasons` make the text precise (approvalText.ts). */
  /** Part 3 (179): `purchase` gets a notification with Deny only (notificationActions.ts). */
  | { kind: 'approval'; key: string; command?: string; message: string; server?: string; reasons?: readonly string[]; purchase?: boolean }
  | { kind: 'error'; key: string; request: string; message: string }
  | { kind: 'healed'; key: string; request: string; patches: number };

export type Notify = (event: NotifyEvent) => void;

/** Key namespaces, so an approval id can never collide with a request id. */
export function approvalKey(approvalId: string): string {
  return 'approval:' + approvalId;
}

export function requestKey(kind: 'error' | 'healed', requestId: string): string {
  return kind + ':' + requestId;
}
