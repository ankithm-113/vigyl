import { DEFAULT_SAVED_CHECKS, normalizeSavedChecks } from './shortcuts';

/**
 * The part 2 phone settings (features 67-72), kept apart from the Month 14
 * record (settings.ts) so neither format changes the other.
 *
 * - lowBandwidth: summarized results, full logs on request. Off by default:
 *   it is a manual switch (no NetInfo dependency to detect a slow link).
 * - savedChecks: which read-only checks become launcher shortcuts and App
 *   Actions. Allow-listed ids only (shortcuts.ts); "health" by default.
 *
 * Anything unreadable falls back to the defaults field by field.
 */

export interface MobileSettings {
  lowBandwidth: boolean;
  savedChecks: string[];
}

export const DEFAULT_MOBILE_SETTINGS: Readonly<MobileSettings> = Object.freeze({
  lowBandwidth: false,
  savedChecks: [...DEFAULT_SAVED_CHECKS],
});

export const MOBILE_SETTINGS_KEY = 'vigyl.mobile.v1';

export function defaultMobileSettings(): MobileSettings {
  return { lowBandwidth: DEFAULT_MOBILE_SETTINGS.lowBandwidth, savedChecks: [...DEFAULT_MOBILE_SETTINGS.savedChecks] };
}

export function parseMobileSettings(raw: string | null | undefined): MobileSettings {
  const settings = defaultMobileSettings();
  if (typeof raw !== 'string' || raw.length > 1000) return settings;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return settings;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return settings;
  const record = value as Record<string, unknown>;
  if (typeof record.lowBandwidth === 'boolean') settings.lowBandwidth = record.lowBandwidth;
  if (Array.isArray(record.savedChecks)) settings.savedChecks = normalizeSavedChecks(record.savedChecks);
  return settings;
}

export function serializeMobileSettings(settings: MobileSettings): string {
  return JSON.stringify({ lowBandwidth: settings.lowBandwidth === true, savedChecks: normalizeSavedChecks(settings.savedChecks) });
}
