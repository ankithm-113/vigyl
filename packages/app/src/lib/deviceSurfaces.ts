import { deriveStatus, type StatusInputs, type StatusSnapshot } from './deviceStatus';
import type { AppSettings } from './settings';

/**
 * Keeps the widget record and the status notification in step with the
 * stores the ws client fills, and with the settings toggles.
 *
 * - widget data off: the stored record is deleted once and the widget draws
 *   its "off" state; nothing about the server is written.
 * - status notification off: the notification is dismissed once and never
 *   posted again until it is turned back on.
 *
 * No React and no native modules (both are passed in), so it runs under
 * node:test. hooks/useDeviceSurfaces.ts binds it.
 */

export interface SurfaceDeps {
  /** Everything deriveStatus needs except the clock and lastSeen. */
  read(): Omit<StatusInputs, 'now' | 'lastSeen'>;
  /** Null until the saved settings are read: nothing is shown or removed before then. */
  settings(): Pick<AppSettings, 'statusNotification' | 'widgetData'> | null;
  widget: { publish(snapshot: StatusSnapshot): Promise<void>; disable(): Promise<void> };
  status: { show(snapshot: StatusSnapshot): Promise<void>; hide(): Promise<void> };
  now?: () => number;
}

export function createDeviceSurfaces(deps: SurfaceDeps) {
  const now = deps.now ?? Date.now;
  let lastSeen: number | null = null;
  // null: not decided yet, so the first update always settles each surface.
  let widgetOn: boolean | null = null;
  let statusOn: boolean | null = null;
  let disposed = false;

  function update(): StatusSnapshot | null {
    if (disposed) return null;
    const settings = deps.settings();
    if (settings === null) return null;
    const snapshot = deriveStatus({ ...deps.read(), now: now(), lastSeen });
    lastSeen = snapshot.lastCheck;

    if (settings.widgetData) {
      widgetOn = true;
      void deps.widget.publish(snapshot).catch(() => undefined);
    } else if (widgetOn !== false) {
      widgetOn = false;
      void deps.widget.disable().catch(() => undefined);
    }

    if (settings.statusNotification) {
      statusOn = true;
      void deps.status.show(snapshot).catch(() => undefined);
    } else if (statusOn !== false) {
      statusOn = false;
      void deps.status.hide().catch(() => undefined);
    }
    return snapshot;
  }

  return {
    update,
    dispose() {
      disposed = true;
    },
  };
}
