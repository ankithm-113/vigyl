import type {
  NotificationBehavior,
  NotificationChannelInput,
  NotificationPermissionsRequest,
  NotificationPermissionsStatus,
  NotificationRequestInput,
} from 'expo-notifications';
import type { NotifyEvent } from './notifyEvents';
import { APPROVAL_CATEGORY, PURCHASE_CATEGORY, approvalData, isApprovalId } from './notificationActions';
import { formatApprovalNotification } from './approvalText';
import { redactText } from './redact';

type Permission = Pick<NotificationPermissionsStatus, 'granted' | 'canAskAgain'>;

export interface NotificationApi {
  setNotificationHandler(handler: { handleNotification(): Promise<NotificationBehavior> }): void;
  getPermissionsAsync(): Promise<Permission>;
  requestPermissionsAsync(options?: NotificationPermissionsRequest): Promise<Permission>;
  scheduleNotificationAsync(request: NotificationRequestInput): Promise<string>;
  setNotificationChannelAsync(id: string, channel: NotificationChannelInput): Promise<unknown>;
}

const MAX_KEYS = 256;
const MAX_BODY_LENGTH = 120;
// SDK 58 routes a null trigger to its fallback channel. Configure that channel
// rather than creating a second one that our immediate notifications never use.
const CHANNEL_ID = 'expo_notifications_fallback_notification_channel';
const HIGH_IMPORTANCE = 6; // AndroidImportance.HIGH in SDK 58

// Part 2 (feature 70): redacted before it is cut, so a cut can never leave
// the start of a secret that the full pattern would have caught.
function shorten(body: string): string {
  const safe = redactText(body);
  return safe.length > MAX_BODY_LENGTH ? safe.slice(0, MAX_BODY_LENGTH - 3) + '...' : safe;
}

function format(event: NotifyEvent): { title: string; body: string } {
  switch (event.kind) {
    case 'approval':
      // The exact command, the server and why it needs approval (approvalText.ts).
      return formatApprovalNotification({
        message: event.message,
        ...(event.command !== undefined ? { command: event.command } : {}),
        ...(event.reasons !== undefined ? { reasons: event.reasons } : {}),
        ...(event.server !== undefined ? { server: event.server } : {}),
      });
    case 'error':
      return {
        title: 'Vigyl: command failed',
        body: shorten(event.request + ': ' + event.message),
      };
    case 'healed':
      return {
        title: 'Vigyl: self-heal succeeded',
        body: shorten(event.request + ' (fixed with ' + event.patches + (event.patches === 1 ? ' patch)' : ' patches)')),
      };
  }
}

/**
 * The approval's own id from its notification key ('approval:' + approvalId).
 * Only the id goes into the notification's data; the actions look it up.
 */
function approvalIdOf(event: NotifyEvent): string | null {
  if (event.kind !== 'approval' || !event.key.startsWith('approval:')) return null;
  const id = event.key.slice('approval:'.length);
  return isApprovalId(id) ? id : null;
}

export function createNotifier(api: NotificationApi, options: { platform?: string; approvalActions?: boolean } = {}) {
  let allowed = false;
  let initialization: Promise<boolean> | undefined;
  const shown = new Set<string>();
  const pending = new Set<string>();

  async function initialize(): Promise<boolean> {
    try {
      api.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowBanner: true,
          shouldShowList: true,
          // Android also suppresses the banner when sound is disabled.
          shouldPlaySound: true,
          shouldSetBadge: false,
        }),
      });
      if (options.platform === 'android') {
        await api.setNotificationChannelAsync(CHANNEL_ID, {
          name: 'Vigyl',
          importance: HIGH_IMPORTANCE,
          sound: 'default',
          showBadge: false,
        });
      }
      let permission = await api.getPermissionsAsync();
      if (!permission.granted && permission.canAskAgain) {
        permission = await api.requestPermissionsAsync({
          ios: { allowAlert: true, allowSound: true, allowBadge: false },
        });
      }
      allowed = permission.granted;
      return allowed;
    } catch {
      return false;
    }
  }

  function init(): Promise<boolean> {
    return initialization ??= initialize();
  }

  async function handle(event: NotifyEvent): Promise<boolean> {
    const { key } = event;
    if (!allowed || shown.has(key) || pending.has(key)) return false;

    // Reserve the key across the native call; simultaneous replays must not
    // schedule twice, but a failed schedule can be retried.
    pending.add(key);
    try {
      // Month 14 (Wear OS): an approval gets Deny / Approve on phone. Both
      // only open the app; see lib/notificationActions.ts.
      const approvalId = options.approvalActions ? approvalIdOf(event) : null;
      // Part 3 (179): a purchase is never approvable from the shade or a watch.
      const purchase = event.kind === 'approval' && event.purchase === true;
      await api.scheduleNotificationAsync({
        content: {
          ...format(event),
          sound: true,
          ...(approvalId !== null ? {
            categoryIdentifier: purchase ? PURCHASE_CATEGORY : APPROVAL_CATEGORY,
            data: approvalData(approvalId, purchase),
          } : {}),
        },
        trigger: null,
      });
      shown.add(key);
      if (shown.size > MAX_KEYS) {
        const oldest = shown.values().next();
        if (!oldest.done) shown.delete(oldest.value);
      }
      return true;
    } catch {
      return false;
    } finally {
      pending.delete(key);
    }
  }

  return { init, handle };
}
