import { useEffect, useMemo, useRef } from 'react';
import { createConnectionController, type ConnectionController } from '../lib/connectionController';
import { notifier } from '../lib/expoNotifications';
import { secureRandomBytes } from '../lib/random';
import { expoAead } from '../lib/aesGcm';
import { VIGYLWSClient } from '../lib/wsClient';
import { useCommandStore } from '../stores/commandStore';
import { useConnectionStore } from '../stores/connectionStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import type { HomeActions } from '../screens/HomeScreen';
import type { MetricsActions } from '../lib/metricsProtocol';
import type { OnCallActions } from '../lib/oncallProtocol';
import type { ServerInfoActions } from '../lib/serverInfo';
import type { TeamActions } from '../lib/teamProtocol';
import type { BillingActions } from '../lib/billing';
import { usePaywallStore } from '../stores/paywallStore';
import { useAlertStore } from '../stores/alertStore';
import { useMobileSettingsStore } from '../stores/mobileSettingsStore';
import { offlineQueue, useQueueStore } from '../stores/queueStore';
import type { IncidentSummary, TimelineItem } from '../lib/incidentMode';
import type { InboxItem } from '../lib/inboxProtocol';
import type { AutonomyActions } from '../lib/autonomyView';

export function createAppController(): ConnectionController {
  return createConnectionController({
    workspaces: useWorkspaceStore,
    commands: useCommandStore,
    connection: useConnectionStore,
    paywall: usePaywallStore,
    alerts: useAlertStore,
    createClient: (workspace, getCredentials) =>
      new VIGYLWSClient(workspace, {
        getCredentials,
        randomBytes: secureRandomBytes,
        // Month 10: servers reached through the relay, end-to-end encrypted.
        aead: expoAead,
        getRelayCredential: id => useWorkspaceStore.getState().getRelayCredential(id),
        saveRelayCredential: (id, credential) => useWorkspaceStore.getState().saveRelayCredential(id, credential),
      }),
    // Fire and forget: the notifier catches its own errors and dedupes by key.
    notify: (event) => {
      void notifier.handle(event);
    },
  });
}

/** True when the controller took the action (returned a request id). */
function attempt(action: () => string | undefined): boolean {
  try {
    return action() !== undefined;
  } catch {
    // not connected: nothing was registered or sent
    return false;
  }
}

/**
 * Thin React glue over the connection controller. Use it exactly once, at the
 * app root: every mount owns its own controller and connection.
 *
 * The actions never throw into the UI. A send while disconnected is refused by
 * the controller; HomeScreen keeps the bar disabled then, so this only guards
 * the gap between a drop and the next render.
 */
export type AppActions = HomeActions & MetricsActions & ServerInfoActions & OnCallActions & AutonomyActions & {
  team: TeamActions;
  billing: BillingActions;
  /** Read-only refresh for the status notification. False when not connected. */
  refreshAlerts: () => boolean;
  /** Part 2: send for the offline queue; the request id, or null when nothing was sent. */
  sendQueued: (text: string) => string | null;
  queue: NonNullable<HomeActions['queue']>;
  fullLogs: NonNullable<HomeActions['fullLogs']>;
  features: () => readonly string[];
  incidents: () => Promise<IncidentSummary[] | null>;
  incidentTimeline: (id: string) => Promise<TimelineItem[] | null>;
  /** Part 3 (167): the agent inbox. */
  inbox: () => Promise<InboxItem[] | null>;
  /** Part 3 (161): the voice agent's fixed read-only commands. */
  readOnly: (command: string) => Promise<string | null>;
  /** Part 3 (164): diagnose a screenshot. */
  diagnoseImage: NonNullable<HomeActions['diagnoseImage']>;
};

/** Low-bandwidth mode is read at send time, so a change applies to the next command. */
function lowBandwidth(): { lowBandwidth: boolean } {
  return { lowBandwidth: useMobileSettingsStore.getState().lowBandwidth };
}

export function useWebSocket(createController: () => ConnectionController = createAppController): AppActions {
  const controller = useRef<ConnectionController | null>(null);

  useEffect(() => {
    const created = createController();
    controller.current = created;
    return () => {
      created.dispose();
      if (controller.current === created) controller.current = null;
    };
    // The factory is fixed for the app's lifetime; re-creating the connection
    // on every render would be the guide's bug all over again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Panel requests reject when there is no controller or connection; the screen shows that.
  const notConnected = (): Promise<never> => Promise.reject(new Error('Not connected'));
  return useMemo<AppActions>(
    () => ({
      // Each returns whether the action was accepted, so the UI can keep the
      // user's text or unlock a decision when nothing was sent.
      send: (text) => attempt(() => controller.current?.send(text, lowBandwidth())),
      sendQueued: (text) => {
        try {
          return controller.current?.send(text, lowBandwidth()) ?? null;
        } catch {
          return null;
        }
      },
      queue: (workspaceId, text) => {
        const result = offlineQueue.enqueue(workspaceId, text);
        useQueueStore.getState().setNotice(result.ok ? null : result.message);
        return result.ok ? { ok: true } : { ok: false, message: result.message };
      },
      fullLogs: (entryId) => controller.current?.fullLogs(entryId) ?? Promise.resolve(false),
      features: () => controller.current?.features() ?? [],
      incidents: () => controller.current?.incidents() ?? notConnected(),
      incidentTimeline: (id) => controller.current?.incidentTimeline(id) ?? notConnected(),
      inbox: () => controller.current?.inbox() ?? notConnected(),
      readOnly: (command) => controller.current?.readOnly(command) ?? notConnected(),
      // Part 3 (139): the code goes straight to the frame; nothing here keeps it.
      approve: (entryId, approvalId, evidence) => attempt(() => evidence === undefined
        ? controller.current?.approve(entryId, approvalId)
        : controller.current?.approve(entryId, approvalId, evidence)),
      diagnoseImage: (note, mime, data) => controller.current?.diagnoseImage(note, mime, data) ?? notConnected(),
      autonomy: (version) => controller.current?.autonomy(version) ?? notConnected(),
      deny: (entryId, approvalId) => attempt(() => controller.current?.deny(entryId, approvalId)),
      metrics: () => controller.current?.metrics() ?? notConnected(),
      serverInfo: () => controller.current?.serverInfo() ?? notConnected(),
      oncall: () => controller.current?.oncall() ?? notConnected(),
      addShift: (deviceId, start, end) => controller.current?.addShift(deviceId, start, end) ?? notConnected(),
      removeShift: id => controller.current?.removeShift(id) ?? notConnected(),
      team: {
        team: () => controller.current?.team.team() ?? notConnected(),
        invite: () => controller.current?.team.invite() ?? notConnected(),
        removeMember: (deviceId) => controller.current?.team.removeMember(deviceId) ?? notConnected(),
      },
      billing: {
        billing: () => controller.current?.billing.billing() ?? notConnected(),
      },
      refreshAlerts: () => {
        try {
          return controller.current?.refreshAlerts() ?? false;
        } catch {
          return false;
        }
      },
    }),
    [],
  );
}
