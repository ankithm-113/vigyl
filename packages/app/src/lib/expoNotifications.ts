import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { createNotifier } from './notifications';
import { STATUS_CATEGORY, STATUS_DATA, registerCategories, type CategoryApi } from './notificationActions';
import { createStatusNotifier, type StatusNotificationApi } from './deviceStatus';
import { useSettingsStore } from '../stores/settingsStore';
import { useInboxStore } from '../stores/inboxStore';

// Month 14: approval notifications carry Deny / Approve on phone (Wear OS).
export const notifier = createNotifier(Notifications, { platform: Platform.OS, approvalActions: true });

export function registerNotificationCategories(): Promise<boolean> {
  return registerCategories(Notifications as unknown as CategoryApi);
}

export const statusNotifier = createStatusNotifier(Notifications as unknown as StatusNotificationApi, {
  category: STATUS_CATEGORY,
  data: STATUS_DATA,
  // Part 3 (166): glance mode turns it into one line and one Refresh, for a watch or a car.
  glance: () => (useSettingsStore.getState().glance ? { waiting: useInboxStore.getState().waiting } : null),
});

/** Taps on a notification or one of its actions, while the app runs. */
export function onNotificationResponse(listener: (response: unknown) => void): () => void {
  const subscription = Notifications.addNotificationResponseReceivedListener(listener);
  return () => subscription.remove();
}

/** The tap that opened the app from cold, if any. Cleared once read. */
export async function takeLaunchResponse(): Promise<unknown> {
  try {
    const response = await Notifications.getLastNotificationResponseAsync();
    if (response) await Notifications.clearLastNotificationResponseAsync();
    return response;
  } catch {
    return null;
  }
}
