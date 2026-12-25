/**
 * The phone-only settings for Month 14's device surfaces (features 36-38).
 *
 * - voice: the push-to-talk button on the command screen. On by default: it
 *   only ever fills the command box, and the microphone is asked for on first
 *   use, not before.
 * - statusNotification: the ongoing "Vigyl status" notification (bridged to a
 *   Wear OS watch by Android). Off by default: a notification that cannot be
 *   swiped away is something the user opts into.
 * - widgetData: whether the home-screen widget is given the server's health.
 *   Off by default: the widget shows the server name and state outside the
 *   app, so the user turns that on.
 *
 * - voiceAgent (part 3 feature 161): the hands-free voice agent on the inbox
 *   screen, reading status and results aloud. Off by default: it speaks out
 *   loud. It can never approve (lib/voiceAgent.ts).
 * - glance (part 3 feature 166): the status notification becomes a glance
 *   (one line, one Refresh action) for a watch or a car. Off by default.
 *
 * Approval notifications (with Approve and Deny) are not a setting here: they
 * existed before, and the actions only open the app.
 *
 * Stored as one small JSON record. Anything unreadable falls back to the
 * defaults field by field; unknown fields are dropped.
 */

export interface AppSettings {
  voice: boolean;
  statusNotification: boolean;
  widgetData: boolean;
  voiceAgent: boolean;
  glance: boolean;
}

export const DEFAULT_SETTINGS: Readonly<AppSettings> = Object.freeze({
  voice: true,
  statusNotification: false,
  widgetData: false,
  voiceAgent: false,
  glance: false,
});

export const SETTINGS_KEY = 'vigyl.settings.v1';

const FIELDS = Object.keys(DEFAULT_SETTINGS) as (keyof AppSettings)[];

export function parseSettings(raw: string | null | undefined): AppSettings {
  const settings: AppSettings = { ...DEFAULT_SETTINGS };
  if (typeof raw !== 'string' || raw.length > 1000) return settings;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return settings;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return settings;
  const record = value as Record<string, unknown>;
  for (const field of FIELDS) {
    const stored = record[field];
    if (typeof stored === 'boolean') settings[field] = stored;
  }
  return settings;
}

export function serializeSettings(settings: AppSettings): string {
  const out: Record<string, boolean> = {};
  for (const field of FIELDS) out[field] = settings[field] === true;
  return JSON.stringify(out);
}
