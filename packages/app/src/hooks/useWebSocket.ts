import { useEffect, useMemo, useRef } from 'react';
import { createConnectionController, type ConnectionController } from '../lib/connectionController';
import { secureRandomBytes } from '../lib/random';
import { VIGYLWSClient } from '../lib/wsClient';
import { useCommandStore } from '../stores/commandStore';
import { useConnectionStore } from '../stores/connectionStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import type { HomeActions } from '../screens/HomeScreen';

export function createAppController(): ConnectionController {
  return createConnectionController({
    workspaces: useWorkspaceStore,
    commands: useCommandStore,
    connection: useConnectionStore,
    createClient: (workspace, getCredentials) =>
      new VIGYLWSClient(workspace, { getCredentials, randomBytes: secureRandomBytes }),
  });
}

/**
 * Thin React glue over the connection controller. Use it exactly once, at the
 * app root: every mount owns its own controller and connection.
 *
 * The actions never throw into the UI. A send while disconnected is refused by
 * the controller; HomeScreen keeps the bar disabled then, so this only guards
 * the gap between a drop and the next render.
 */
export function useWebSocket(createController: () => ConnectionController = createAppController): HomeActions {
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

  return useMemo<HomeActions>(
    () => ({
      send: (text) => {
        try {
          controller.current?.send(text);
        } catch {
          // not connected: the bar is disabled; nothing was registered or sent
        }
      },
      approve: (entryId, approvalId) => {
        try {
          controller.current?.approve(entryId, approvalId);
        } catch {
          // not connected: the approval stays waiting and reappears on reconnect
        }
      },
      deny: (entryId, approvalId) => {
        try {
          controller.current?.deny(entryId, approvalId);
        } catch {
          // as above
        }
      },
    }),
    [],
  );
}
