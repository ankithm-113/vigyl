/**
 * The extension's settings. The URLs are machine-scoped in package.json, and
 * read here from the user (global) value or the default only: a workspace's
 * .vscode/settings.json, which a cloned repository controls, can never point
 * the key at another port. There is no API key setting; see secret.ts.
 */
import { DEFAULT_API_PORT, DEFAULT_API_URL, DEFAULT_DASHBOARD_PORT, DEFAULT_DASHBOARD_URL, loopbackUrl } from './loopback';

export interface ConfigInspect<T> {
  defaultValue?: T;
  globalValue?: T;
  workspaceValue?: T;
  workspaceFolderValue?: T;
}

/** The subset of vscode.WorkspaceConfiguration read here. Nothing is ever written. */
export interface ConfigLike {
  inspect<T>(section: string): ConfigInspect<T> | undefined;
}

export interface Settings {
  apiUrl: string;
  dashboardUrl: string;
  refreshSeconds: number;
  /** Set when a URL is not loopback; the extension then makes no requests. */
  error?: string;
}

function userValue<T>(config: ConfigLike, name: string): T | undefined {
  const found = config.inspect<T>(name);
  return found?.globalValue ?? found?.defaultValue;
}

export function readSettings(config: ConfigLike): Settings {
  const api = loopbackUrl(userValue<string>(config, 'apiUrl') ?? DEFAULT_API_URL, DEFAULT_API_PORT);
  const dashboard = loopbackUrl(userValue<string>(config, 'dashboardUrl') ?? DEFAULT_DASHBOARD_URL, DEFAULT_DASHBOARD_PORT);
  const rawRefresh = userValue<number>(config, 'refreshSeconds');
  const refreshSeconds = typeof rawRefresh === 'number' && Number.isFinite(rawRefresh) ? Math.min(3600, Math.max(0, Math.floor(rawRefresh))) : 30;
  const settings: Settings = {
    apiUrl: api.ok ? api.url : DEFAULT_API_URL,
    dashboardUrl: dashboard.ok ? dashboard.url : DEFAULT_DASHBOARD_URL,
    refreshSeconds: refreshSeconds > 0 && refreshSeconds < 5 ? 5 : refreshSeconds,
  };
  if (!api.ok) settings.error = 'vigyl.apiUrl: ' + api.reason;
  else if (!dashboard.ok) settings.error = 'vigyl.dashboardUrl: ' + dashboard.reason;
  return settings;
}
