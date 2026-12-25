import { useEffect, useRef } from 'react';
import { createDeviceSurfaces } from '../lib/deviceSurfaces';
import { createWidgetPublisher } from '../lib/deviceStatus';
import { createActionRouter } from '../lib/notificationActions';
import {
  onNotificationResponse, registerNotificationCategories, statusNotifier, takeLaunchResponse,
} from '../lib/expoNotifications';
import { secureStore } from '../lib/secureStore';
import { renderWidgets } from '../widget/register';
import { navigationRef } from '../navigation/ref';
import { useAlertStore } from '../stores/alertStore';
import { useApprovalFocusStore } from '../stores/approvalFocusStore';
import { useCommandStore } from '../stores/commandStore';
import { useConnectionStore } from '../stores/connectionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useInboxStore } from '../stores/inboxStore';
import { isPurchaseApproval } from '../lib/purchaseCard';
import type { HomeActions } from '../screens/HomeScreen';

/** How often "last check" is redrawn while nothing else changes. */
export const SURFACE_TICK_MS = 60_000;

type SurfaceActions = Pick<HomeActions, 'deny'> & {
  refreshAlerts?: () => boolean;
  /** Part 2 (feature 69): the status notification's Health action, through the shortcut allow-list. */
  runCheck?: (id: string) => void;
};

/**
 * Month 14 at the app root: the widget record, the status notification and
 * the notification actions (Wear OS). Use it once, beside useWebSocket.
 */
export function useDeviceSurfaces(actions: SurfaceActions): void {
  const latest = useRef(actions);
  latest.current = actions;

  useEffect(() => {
    void registerNotificationCategories();

    const surfaces = createDeviceSurfaces({
      read: () => {
        const workspaces = useWorkspaceStore.getState();
        const connection = useConnectionStore.getState();
        const inbox = useInboxStore.getState();
        return {
          // Part 3 (167): the count the active server's inbox last gave, never another server's.
          inboxWaiting: inbox.workspaceId !== null && inbox.workspaceId === workspaces.activeId ? inbox.waiting : null,
          workspaceName: workspaces.workspaces.find(w => w.id === workspaces.activeId)?.name ?? null,
          status: connection.status,
          agentState: connection.agentState,
          commands: useCommandStore.getState().commands,
          alerts: useAlertStore.getState().alerts,
        };
      },
      settings: () => {
        const settings = useSettingsStore.getState();
        return settings.loaded ? settings : null;
      },
      widget: createWidgetPublisher({ storage: secureStore, render: renderWidgets }),
      status: statusNotifier,
    });

    const router = createActionRouter({
      findApproval: (approvalId) => {
        const entry = useCommandStore.getState().commands.find(e =>
          e.status === 'awaiting_approval' && e.approval?.approvalId === approvalId && e.approval.decision === undefined);
        return entry ? { entryId: entry.id, ...(isPurchaseApproval(entry.approval) ? { purchase: true } : {}) } : null;
      },
      connected: () => useConnectionStore.getState().connected,
      deny: (entryId, approvalId) => latest.current.deny(entryId, approvalId),
      focusApproval: (approvalId, confirm) => {
        useApprovalFocusStore.getState().focus(approvalId, confirm);
        if (navigationRef.isReady()) navigationRef.navigate('Home');
      },
      refresh: () => {
        latest.current.refreshAlerts?.();
        surfaces.update();
      },
      runCheck: (check) => {
        latest.current.runCheck?.(check);
      },
    });

    const onChange = () => {
      surfaces.update();
      router.retry();
    };
    const unsubscribers = [
      useWorkspaceStore.subscribe(onChange),
      useConnectionStore.subscribe(onChange),
      useCommandStore.subscribe(onChange),
      useAlertStore.subscribe(onChange),
      useSettingsStore.subscribe(onChange),
      useInboxStore.subscribe(onChange),
      onNotificationResponse(response => { router.handle(response); }),
    ];
    let active = true;
    void takeLaunchResponse().then(response => {
      if (active && response) router.handle(response);
    });
    const timer = setInterval(() => surfaces.update(), SURFACE_TICK_MS);
    surfaces.update();

    return () => {
      active = false;
      clearInterval(timer);
      for (const unsubscribe of unsubscribers) unsubscribe();
      surfaces.dispose();
    };
  }, []);
}
