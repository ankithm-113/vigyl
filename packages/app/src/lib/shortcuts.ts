/**
 * Assistant and launcher shortcuts (part 2, feature 68): "Hey Google, open
 * production health in Vigyl", a long-press on the app icon, or a pinned
 * shortcut, each runs a saved READ-ONLY check.
 *
 * The safety rule is enforced here, in one place: a shortcut, a deep link or
 * an App Action carries only an id, and the handler looks that id up in the
 * fixed allow-list below. What runs is the list's own command text, never
 * anything from the intent, so no voice phrase, link or forged shortcut can
 * run a write, a destructive request or an approval. An unknown id is refused.
 *
 * Every command here is answered by the daemon without the shell path or a
 * model: /health and /incident list read state; Alerts and Agents only open a
 * screen.
 */

export type CheckAction =
  | { kind: 'command'; command: '/health' | '/incident list' }
  | { kind: 'screen'; screen: 'Alerts' | 'Pipeline' };

export interface ReadCheck {
  id: string;
  /** Launcher label: Android shows about 10 characters on the icon menu. */
  shortLabel: string;
  title: string;
  action: CheckAction;
}

export const READ_CHECKS: readonly ReadCheck[] = Object.freeze([
  Object.freeze({ id: 'health', shortLabel: 'Health', title: 'Is production healthy?', action: Object.freeze({ kind: 'command', command: '/health' }) }),
  Object.freeze({ id: 'incidents', shortLabel: 'Incidents', title: 'Open incidents', action: Object.freeze({ kind: 'command', command: '/incident list' }) }),
  Object.freeze({ id: 'alerts', shortLabel: 'Alerts', title: 'Recent alerts', action: Object.freeze({ kind: 'screen', screen: 'Alerts' }) }),
  Object.freeze({ id: 'agents', shortLabel: 'Agents', title: 'What is running', action: Object.freeze({ kind: 'screen', screen: 'Pipeline' }) }),
]) as readonly ReadCheck[];

export const CHECK_IDS: readonly string[] = READ_CHECKS.map(check => check.id);

/** Android shows four or five shortcuts; the saved checks are capped at four. */
export const MAX_SAVED_CHECKS = 4;
export const DEFAULT_SAVED_CHECKS: readonly string[] = Object.freeze(['health']);

export const SHORTCUT_SCHEME = 'vigyl';
export const SHORTCUT_HOST = 'shortcut';
/** Dynamic shortcut ids are this prefix plus a check id. */
export const DYNAMIC_PREFIX = 'vigyl.check.';

export function findCheck(id: unknown): ReadCheck | null {
  if (typeof id !== 'string') return null;
  return READ_CHECKS.find(check => check.id === id) ?? null;
}

export function shortcutUrl(id: string): string {
  return SHORTCUT_SCHEME + '://' + SHORTCUT_HOST + '/' + id;
}

const URL_PATTERN = new RegExp('^' + SHORTCUT_SCHEME + '://' + SHORTCUT_HOST + '/([a-z]{1,20})/?([?#].*)?$');

/** The check id from vigyl://shortcut/<id>, or null for any other link. */
export function parseShortcutUrl(url: unknown): string | null {
  if (typeof url !== 'string' || url.length > 200) return null;
  const match = URL_PATTERN.exec(url.trim());
  return match ? match[1] ?? null : null;
}

/** The check id from a dynamic shortcut (expo-quick-actions) action, or null. */
export function parseQuickAction(action: unknown): string | null {
  if (typeof action !== 'object' || action === null) return null;
  const id = (action as { id?: unknown }).id;
  if (typeof id !== 'string' || !id.startsWith(DYNAMIC_PREFIX)) return null;
  return id.slice(DYNAMIC_PREFIX.length);
}

/** Saved checks as stored: allow-listed ids only, no repeats, at most four. */
export function normalizeSavedChecks(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_SAVED_CHECKS];
  const out: string[] = [];
  for (const id of value) {
    if (typeof id === 'string' && findCheck(id) && !out.includes(id)) out.push(id);
    if (out.length >= MAX_SAVED_CHECKS) break;
  }
  return out;
}

export interface QuickActionItem {
  id: string;
  title: string;
  icon: null;
  params: { check: string };
}

/** The dynamic launcher shortcuts for the user's saved checks. */
export function dynamicShortcutItems(saved: readonly string[]): QuickActionItem[] {
  return normalizeSavedChecks(saved).map(id => {
    const check = findCheck(id)!;
    return { id: DYNAMIC_PREFIX + id, title: check.title, icon: null, params: { check: id } };
  });
}

export type ShortcutOutcome = 'ran' | 'opened' | 'refused';

export interface ShortcutDeps {
  /** Send (or queue, when offline) one of the allow-listed read commands. */
  run(command: CheckAction & { kind: 'command' }): void;
  open(screen: (CheckAction & { kind: 'screen' })['screen']): void;
}

/**
 * The only entry point for shortcuts, links and App Actions. It takes an id
 * and nothing else.
 */
export function createShortcutHandler(deps: ShortcutDeps) {
  return {
    handle(id: unknown): ShortcutOutcome {
      const check = findCheck(id);
      if (!check) return 'refused';
      if (check.action.kind === 'command') {
        deps.run(check.action);
        return 'ran';
      }
      deps.open(check.action.screen);
      return 'opened';
    },
  };
}

export type ShortcutHandler = ReturnType<typeof createShortcutHandler>;
