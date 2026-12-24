import { useEffect, useMemo, useRef } from 'react';
import { Linking } from 'react-native';
import { FEATURE_INCIDENTS } from '../lib/incidentMode';
import { waitForCommandEnd } from '../lib/queueDispatch';
import {
  createShortcutHandler, dynamicShortcutItems, parseQuickAction, parseShortcutUrl, type QuickActionItem,
} from '../lib/shortcuts';
import { isUrgent } from '../lib/alertsProtocol';
import { navigationRef } from '../navigation/ref';
import { useAlertStore } from '../stores/alertStore';
import { useCommandStore } from '../stores/commandStore';
import { useConnectionStore } from '../stores/connectionStore';
import { useIncidentStore } from '../stores/incidentStore';
import { useMobileSettingsStore } from '../stores/mobileSettingsStore';
import { offlineQueue, useQueueStore } from '../stores/queueStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import type { AppActions } from './useWebSocket';

/** How often open incidents are read again while connected. */
export const INCIDENT_POLL_MS = 60_000;
/** How long a shortcut that opened the app cold waits for navigation to be ready. */
const NAVIGATION_WAIT_MS = 5000;

type MobileActions = Pick<AppActions, 'send' | 'sendQueued' | 'features' | 'incidents'>;

interface QuickActionsModule {
  initial?: unknown;
  setItems?(items: QuickActionItem[]): Promise<void>;
  addListener?(listener: (action: unknown) => void): { remove(): void };
}

/**
 * expo-quick-actions, loaded lazily: its native module exists only in the
 * EAS build, so Expo Go and Jest get null and shortcuts are simply absent.
 */
function quickActions(): QuickActionsModule | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('expo-quick-actions') as QuickActionsModule;
  } catch {
    return null;
  }
}

function activeWorkspaceId(): string | null {
  return useWorkspaceStore.getState().activeId;
}

/**
 * Part 2 at the app root (features 67, 68, 71, 72): flush the offline queue
 * on reconnect, route shortcuts and links through the read-only allow-list,
 * keep the launcher's dynamic shortcuts in step with the saved checks, and
 * read open incidents for the banner. Use it once, beside useWebSocket.
 */
export function useMobileFeatures(actions: MobileActions): { runCheck: (id: string) => void } {
  const latest = useRef(actions);
  latest.current = actions;
  const handlerRef = useRef<ReturnType<typeof createShortcutHandler> | null>(null);

  useEffect(() => {
    let active = true;
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const whenNavigationReady = (go: () => void, waited = 0): void => {
      if (!active) return;
      if (navigationRef.isReady()) {
        go();
        return;
      }
      if (waited >= NAVIGATION_WAIT_MS) return;
      const timer = setTimeout(() => {
        timers.delete(timer);
        whenNavigationReady(go, waited + 100);
      }, 100);
      timers.add(timer);
    };

    // --- the offline queue (feature 67) -------------------------------------
    const tryFlush = (): void => {
      const workspaceId = activeWorkspaceId();
      if (workspaceId === null || !useConnectionStore.getState().connected) return;
      if (offlineQueue.isPaused(workspaceId) || offlineQueue.isFlushing(workspaceId)) return;
      if (offlineQueue.items(workspaceId).length === 0) return;
      void offlineQueue.flush(workspaceId, {
        connected: () => active && useConnectionStore.getState().connected && activeWorkspaceId() === workspaceId,
        confirmStale: (item, ageMs) => useQueueStore.getState().ask(item, ageMs),
        dispatch: async (item) => {
          const id = latest.current.sendQueued(item.text);
          if (id === null) return 'not_sent';
          return waitForCommandEnd(useCommandStore, id, { serverNow: () => useConnectionStore.getState().serverNow() });
        },
      }).then((result) => {
        if (result.stopped === 'failed') {
          useQueueStore.getState().setNotice('A queued command did not finish, so the rest are on hold.');
        }
      }, () => undefined);
    };

    // --- incidents for the banner (feature 72) -------------------------------
    let incidentsInFlight = false;
    const refreshIncidents = (): void => {
      const workspaceId = activeWorkspaceId();
      useIncidentStore.getState().setWorkspace(workspaceId);
      if (workspaceId === null || incidentsInFlight || !useConnectionStore.getState().connected) return;
      if (!latest.current.features().includes(FEATURE_INCIDENTS)) return;
      incidentsInFlight = true;
      latest.current.incidents().then((list) => {
        if (active && list) useIncidentStore.getState().setIncidents(workspaceId, list);
      }, () => undefined).finally(() => { incidentsInFlight = false; });
    };

    // --- shortcuts and links (feature 68) -------------------------------------
    const handler = createShortcutHandler({
      run: (action) => {
        // Only the allow-list's own text reaches here. Offline, it waits in the queue like a typed command.
        if (useConnectionStore.getState().connected) {
          latest.current.send(action.command);
        } else {
          const workspaceId = activeWorkspaceId();
          if (workspaceId !== null) offlineQueue.enqueue(workspaceId, action.command);
        }
        whenNavigationReady(() => navigationRef.navigate('Home'));
      },
      open: (screen) => {
        whenNavigationReady(() => navigationRef.navigate('Pipeline', screen === 'Alerts' ? { screen: 'Alerts' } : undefined));
      },
    });
    handlerRef.current = handler;

    const onUrl = (url: string | null | undefined): void => {
      const id = parseShortcutUrl(url);
      if (id !== null) handler.handle(id);
    };
    void Linking.getInitialURL().then(url => { if (active) onUrl(url); }, () => undefined);
    const linkSubscription = Linking.addEventListener('url', ({ url }) => onUrl(url));

    const qa = quickActions();
    let qaSubscription: { remove(): void } | null = null;
    try {
      const initial = parseQuickAction(qa?.initial);
      if (initial !== null) handler.handle(initial);
      qaSubscription = qa?.addListener?.((action) => {
        const id = parseQuickAction(action);
        if (id !== null) handler.handle(id);
      }) ?? null;
    } catch {
      qaSubscription = null;
    }
    let shownItems = '';
    const syncDynamicShortcuts = (): void => {
      const settings = useMobileSettingsStore.getState();
      if (!settings.loaded || typeof qa?.setItems !== 'function') return;
      const items = dynamicShortcutItems(settings.savedChecks);
      const key = JSON.stringify(items);
      if (key === shownItems) return;
      shownItems = key;
      try {
        void qa.setItems(items).catch(() => { shownItems = ''; });
      } catch {
        shownItems = '';
      }
    };

    // --- wiring -----------------------------------------------------------------
    void offlineQueue.load().then(() => { if (active) tryFlush(); });
    void useMobileSettingsStore.getState().load();

    let wasConnected = useConnectionStore.getState().connected;
    let lastWorkspace = activeWorkspaceId();
    let lastBanner = useAlertStore.getState().banner?.id ?? null;
    const unsubscribers = [
      useConnectionStore.subscribe((state) => {
        if (state.connected && !wasConnected) {
          // The client reports 'connected' just before it hands over the hello
          // with the server's features: act once that has been read.
          const timer = setTimeout(() => {
            timers.delete(timer);
            if (!active) return;
            tryFlush();
            refreshIncidents();
          }, 0);
          timers.add(timer);
        }
        wasConnected = state.connected;
      }),
      useWorkspaceStore.subscribe(() => {
        const workspaceId = activeWorkspaceId();
        if (workspaceId === lastWorkspace) return;
        lastWorkspace = workspaceId;
        useIncidentStore.getState().setWorkspace(workspaceId);
      }),
      useQueueStore.subscribe((state, previous) => {
        if (state.paused !== previous.paused || state.items.length > previous.items.length) tryFlush();
      }),
      useAlertStore.subscribe((state) => {
        const banner = state.banner;
        if (!banner || banner.id === lastBanner) return;
        lastBanner = banner.id;
        // A new error, critical or escalation alert may mean an incident was opened.
        if (isUrgent(banner.level) || banner.source === 'escalation') refreshIncidents();
      }),
      useMobileSettingsStore.subscribe(syncDynamicShortcuts),
    ];
    const poll = setInterval(refreshIncidents, INCIDENT_POLL_MS);
    syncDynamicShortcuts();

    return () => {
      active = false;
      handlerRef.current = null;
      clearInterval(poll);
      for (const timer of timers) clearTimeout(timer);
      for (const unsubscribe of unsubscribers) unsubscribe();
      linkSubscription.remove();
      qaSubscription?.remove();
    };
  }, []);

  return useMemo(() => ({
    runCheck: (id: string) => { handlerRef.current?.handle(id); },
  }), []);
}
