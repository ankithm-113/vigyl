import type { AgentState } from './wsClient';
import type { AlertItem } from './alertsProtocol';
import type { KeyValueStore } from './storage';
import { GLANCE_CATEGORY, GLANCE_DATA, glanceLine } from './glance';

/**
 * What the home-screen widget and the "Vigyl status" notification show
 * (Month 14 features 37 and 38), derived from the stores the ws client fills.
 *
 * It leaves the app (a widget is drawn by the launcher, a notification by the
 * system and the watch), so it holds as little as possible: the server's
 * display name, up / degraded / unreachable, when the phone last heard from
 * it, and whether a deploy is running. Never the device id, host, secret,
 * relay credential, command text or output, or alert text: a deploy is
 * recognised from the command text, but only the fact is kept.
 */

export type Health = 'up' | 'degraded' | 'unreachable' | 'none';

export interface StatusSnapshot {
  v: 1;
  /** The server's display name, or null when none is selected. */
  server: string | null;
  health: Health;
  /** When the phone last heard from the server (ms since epoch), or null. */
  lastCheck: number | null;
  /** Some command is running on the server. */
  busy: boolean;
  deploy: { active: boolean; since: number | null };
  /**
   * Part 3 (167/38): how many inbox items wait for a person, as the active
   * server's inbox last said. Optional: a record without it (written by an
   * older app, or with no inbox read yet) still renders, without the count.
   */
  inbox?: number;
}

/** The widget shows at most this; a larger count is drawn as "999+". */
export const MAX_INBOX_COUNT = 999;

export interface StatusInputs {
  workspaceName: string | null;
  status: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'unauthorized';
  agentState: AgentState;
  commands: readonly { text: string; status: string; timestamp: Date }[];
  alerts: readonly Pick<AlertItem, 'source' | 'level' | 'at'>[];
  now: number;
  /** The previous snapshot's lastCheck, kept while the server is unreachable. */
  lastSeen: number | null;
  /** Part 3 (167): the active server's inbox count, or null/absent when unknown. */
  inboxWaiting?: number | null;
}

function inboxCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_INBOX_COUNT + 1;
}

/** A health alert at error or critical this recent marks the server degraded. */
export const DEGRADED_WINDOW_MS = 30 * 60 * 1000;
export const MAX_SERVER_NAME = 40;
export const WIDGET_KEY = 'vigyl.widget.v1';

const DEPLOY_WORDS = new RegExp('(^|[^a-z])(deploy|deploying|deployment|release|rollout|roll out|ship it|publish)([^a-z]|$)', 'i');

export function isDeployRequest(text: string): boolean {
  return DEPLOY_WORDS.test(text);
}

function displayName(name: string | null): string | null {
  if (typeof name !== 'string') return null;
  let out = '';
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 32 || (code >= 127 && code < 160) ? ' ' : char;
  }
  const trimmed = out.trim().slice(0, MAX_SERVER_NAME).trim();
  return trimmed || null;
}

function running(status: string): boolean {
  return status === 'pending' || status === 'streaming';
}

export function deriveStatus(inputs: StatusInputs): StatusSnapshot {
  const server = displayName(inputs.workspaceName);
  const connected = inputs.status === 'connected';
  const active = connected ? inputs.commands.filter(entry => running(entry.status)) : [];
  const deploys = active.filter(entry => isDeployRequest(entry.text));
  const since = deploys.reduce<number | null>((earliest, entry) => {
    const at = entry.timestamp.getTime();
    return Number.isFinite(at) && (earliest === null || at < earliest) ? at : earliest;
  }, null);

  let health: Health;
  if (server === null) health = 'none';
  else if (!connected) health = 'unreachable';
  else {
    const newestHealth = inputs.alerts
      .filter(alert => alert.source === 'health')
      .reduce<Pick<AlertItem, 'level' | 'at'> | null>((newest, alert) =>
        newest === null || Date.parse(alert.at) > Date.parse(newest.at) ? alert : newest, null);
    const recent = newestHealth !== null && inputs.now - Date.parse(newestHealth.at) <= DEGRADED_WINDOW_MS;
    health = recent && (newestHealth.level === 'error' || newestHealth.level === 'critical') ? 'degraded' : 'up';
  }

  // Only while connected: a count from a server the phone cannot reach may be stale.
  const waiting = inputs.inboxWaiting;
  const inbox = connected && server !== null && typeof waiting === 'number' && Number.isFinite(waiting) && waiting >= 0
    ? Math.min(MAX_INBOX_COUNT + 1, Math.floor(waiting))
    : undefined;

  return {
    v: 1,
    server,
    health,
    lastCheck: server === null ? null : connected ? inputs.now : inputs.lastSeen,
    busy: connected && (active.length > 0 || inputs.agentState.machinePeer !== 'idle'),
    deploy: { active: deploys.length > 0, since },
    ...(inbox === undefined ? {} : { inbox }),
  };
}

const HEALTH: readonly Health[] = ['up', 'degraded', 'unreachable', 'none'];

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function time(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

/** The widget's stored record, checked field by field; anything else is refused whole. */
export function parseSnapshot(raw: string | null | undefined): StatusSnapshot | null {
  if (typeof raw !== 'string' || raw.length > 600) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  // Exactly the old key set, or the old set plus `inbox` (part 3): nothing else.
  const keys = ['v', 'server', 'health', 'lastCheck', 'busy', 'deploy'];
  if (!exactKeys(value, keys) && !exactKeys(value, [...keys, 'inbox'])) return null;
  const { v, server, health, lastCheck, busy, deploy } = value;
  if (v !== 1 || !(server === null || (typeof server === 'string' && displayName(server) === server))) return null;
  if (typeof health !== 'string' || !HEALTH.includes(health as Health) || !time(lastCheck) || typeof busy !== 'boolean') return null;
  if (!exactKeys(deploy, ['active', 'since']) || typeof deploy.active !== 'boolean' || !time(deploy.since)) return null;
  const hasInbox = Object.prototype.hasOwnProperty.call(value, 'inbox');
  if (hasInbox && !inboxCount(value.inbox)) return null;
  return {
    v: 1, server, health: health as Health, lastCheck, busy, deploy: { active: deploy.active, since: deploy.since },
    ...(hasInbox ? { inbox: value.inbox as number } : {}),
  };
}

/** Rebuilt from the known fields only, so nothing else can be written. */
export function serializeSnapshot(snapshot: StatusSnapshot): string {
  return JSON.stringify({
    v: 1,
    server: displayName(snapshot.server),
    health: snapshot.health,
    lastCheck: snapshot.lastCheck,
    busy: snapshot.busy === true,
    deploy: { active: snapshot.deploy.active === true, since: snapshot.deploy.since },
    ...(inboxCount(snapshot.inbox) ? { inbox: snapshot.inbox } : {}),
  });
}

/** The widget's inbox line, or null when the count is unknown. */
export function inboxLine(snapshot: StatusSnapshot): string | null {
  if (!inboxCount(snapshot.inbox) || snapshot.server === null) return null;
  if (snapshot.inbox === 0) return 'Inbox clear';
  return (snapshot.inbox > MAX_INBOX_COUNT ? MAX_INBOX_COUNT + '+' : String(snapshot.inbox)) + ' waiting in inbox';
}

/** "14:05" in the phone's time zone. */
export function formatClock(ms: number): string {
  const date = new Date(ms);
  return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
}

export const HEALTH_LABEL: Record<Health, string> = {
  up: 'Up',
  degraded: 'Degraded',
  unreachable: 'Unreachable',
  none: 'No server',
};

/** One line for the status notification (and the widget's subtitle). */
export function statusLine(snapshot: StatusSnapshot): string {
  if (snapshot.server === null) return 'No server selected';
  if (snapshot.deploy.active) {
    return 'Deploy in progress' + (snapshot.deploy.since !== null ? ' since ' + formatClock(snapshot.deploy.since) : '');
  }
  const checked = snapshot.lastCheck !== null ? ' · checked ' + formatClock(snapshot.lastCheck) : '';
  return HEALTH_LABEL[snapshot.health] + (snapshot.busy ? ' · working' : '') + checked;
}

/** Equal for display: lastCheck within the same minute counts as unchanged. */
function sameForDisplay(a: StatusSnapshot, b: StatusSnapshot): boolean {
  const minute = (t: number | null) => (t === null ? null : Math.floor(t / 60000));
  return a.server === b.server && a.health === b.health && a.busy === b.busy &&
    a.deploy.active === b.deploy.active && a.deploy.since === b.deploy.since && a.inbox === b.inbox &&
    minute(a.lastCheck) === minute(b.lastCheck);
}

/**
 * The shared store between the app and the widget. The ws client's stores
 * feed `publish`; the widget's headless task reads it with `read`. When the
 * widget-data setting is off, `disable` deletes the record and the widget
 * draws its "off" state.
 */
export function createWidgetPublisher(deps: {
  storage: Pick<KeyValueStore, 'getItemAsync' | 'setItemAsync' | 'deleteItemAsync'>;
  render(snapshot: StatusSnapshot | null): Promise<void>;
}) {
  let last: StatusSnapshot | null = null;
  let enabled = false;
  let queue: Promise<unknown> = Promise.resolve();
  const run = (action: () => Promise<void>): Promise<void> => {
    const result = queue.then(action).catch(() => undefined);
    queue = result;
    return result;
  };

  return {
    publish(snapshot: StatusSnapshot): Promise<void> {
      return run(async () => {
        if (enabled && last !== null && sameForDisplay(last, snapshot)) return;
        enabled = true;
        await deps.storage.setItemAsync(WIDGET_KEY, serializeSnapshot(snapshot));
        // Only a written record counts as published: a failed write retries next time.
        last = snapshot;
        await deps.render(snapshot);
      });
    },
    disable(): Promise<void> {
      return run(async () => {
        enabled = false;
        last = null;
        await deps.storage.deleteItemAsync(WIDGET_KEY);
        await deps.render(null);
      });
    },
    lastPublished: () => last,
  };
}

export async function readWidgetSnapshot(storage: Pick<KeyValueStore, 'getItemAsync'>): Promise<StatusSnapshot | null> {
  try {
    return parseSnapshot(await storage.getItemAsync(WIDGET_KEY));
  } catch {
    return null;
  }
}

// --- the ongoing status notification ---------------------------------------

export const STATUS_NOTIFICATION_ID = 'vigyl-status';
export const STATUS_CHANNEL_ID = 'vigyl-status';
const LOW_IMPORTANCE = 4; // AndroidImportance.LOW in SDK 58: no sound, no heads-up
/**
 * AndroidNotificationVisibility.PUBLIC: shown in full on the lock screen
 * (part 2, feature 69). Safe because the status line holds only the server
 * name, its health and deploy state (see the top of this file).
 */
export const LOCKSCREEN_PUBLIC = 1;

export interface StatusNotificationApi {
  setNotificationChannelAsync(id: string, channel: {
    name: string; importance: number; sound: null; showBadge: boolean; lockscreenVisibility: number;
  }): Promise<unknown>;
  scheduleNotificationAsync(request: {
    identifier: string;
    content: {
      title: string; body: string; sticky: boolean; autoDismiss: boolean; sound: false;
      categoryIdentifier: string; data: Record<string, unknown>;
    };
    trigger: { channelId: string };
  }): Promise<string>;
  dismissNotificationAsync(identifier: string): Promise<void>;
}

export function createStatusNotifier(api: StatusNotificationApi, options: {
  category: string;
  data: Record<string, unknown>;
  /**
   * Part 3 feature 166: when it returns non-null, the notification is a glance
   * instead (one line, the glance category with its one Refresh action).
   */
  glance?: () => { waiting: number | null } | null;
}) {
  let channel: Promise<unknown> | null = null;
  let shown: string | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const run = (action: () => Promise<void>): Promise<void> => {
    const result = queue.then(action).catch(() => undefined);
    queue = result;
    return result;
  };

  return {
    show(snapshot: StatusSnapshot): Promise<void> {
      return run(async () => {
        const title = snapshot.server === null ? 'Vigyl' : 'Vigyl · ' + snapshot.server;
        const glance = options.glance?.() ?? null;
        const body = glance === null ? statusLine(snapshot) : glanceLine(snapshot, glance.waiting);
        const category = glance === null ? options.category : GLANCE_CATEGORY;
        const data: Record<string, unknown> = glance === null ? { ...options.data } : { ...GLANCE_DATA };
        if (shown === title + '|' + body + '|' + category) return;
        channel ??= api.setNotificationChannelAsync(STATUS_CHANNEL_ID, {
          name: 'Vigyl status', importance: LOW_IMPORTANCE, sound: null, showBadge: false, lockscreenVisibility: LOCKSCREEN_PUBLIC,
        });
        try {
          await channel;
        } catch (error) {
          channel = null;
          throw error;
        }
        // The same identifier replaces the notification instead of stacking.
        await api.scheduleNotificationAsync({
          identifier: STATUS_NOTIFICATION_ID,
          content: {
            title, body, sticky: true, autoDismiss: false, sound: false,
            categoryIdentifier: category, data,
          },
          trigger: { channelId: STATUS_CHANNEL_ID },
        });
        shown = title + '|' + body + '|' + category;
      });
    },
    hide(): Promise<void> {
      return run(async () => {
        shown = null;
        await api.dismissNotificationAsync(STATUS_NOTIFICATION_ID);
      });
    },
  };
}
