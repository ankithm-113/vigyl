/**
 * `vigyl api-key` and `vigyl api status` — keys for the REST API (Month 9).
 *
 * A key lets its holder run requests on this machine (never approve them), so
 * it is treated like a webhook secret: printed once by `create` and never
 * again. Only its SHA-256 is stored, owner-only, in .vigyl/api-keys.json.
 * Keys are made, listed and revoked here and only here; the API server has no
 * endpoint for any of it.
 */
import chalk from 'chalk';
import {
  API_SCOPES,
  ApiKeyStore,
  ConfigError,
  MAX_API_KEY_EXPIRY_DAYS,
  apiBindingWarning,
  apiKeysPath,
  isApiKeyId,
  loadConfig,
  type ApiKeySummary,
  type VigylConfig,
} from '@vigylx/daemon';

export interface ApiCommandOptions {
  loadConfig?: () => VigylConfig;
}

const NL = String.fromCharCode(10);
const DIGITS = new RegExp('^[0-9]{1,5}$');

function withConfig(options: ApiCommandOptions): { config: VigylConfig; store: ApiKeyStore } | undefined {
  try {
    const config = (options.loadConfig ?? loadConfig)();
    return { config, store: new ApiKeyStore(config.workspace_root) };
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

/** The base URL a caller uses, built from api.host and api.port. */
export function apiBaseUrl(config: Pick<VigylConfig, 'api'>): string {
  const { host, port } = config.api;
  let shown = host === '0.0.0.0' || host === '::' || host === '[::]' ? 'YOUR-SERVER-ADDRESS' : host;
  if (shown.includes(':') && !shown.startsWith('[')) shown = '[' + shown + ']';
  return 'http://' + shown + ':' + port + '/v1';
}

/** The header, double-quoted so the shell expands the variable. */
const AUTH = '"Authorization: Bearer $VIGYL_API_KEY"';

/** curl examples. The key is read from a variable, never written inline. */
export function apiCurlExamples(baseUrl: string): string[] {
  return [
    "export VIGYL_API_KEY='<the key above>'",
    "curl -sS -X POST '" + baseUrl + "/commands' -H " + AUTH + ' ' +
      "-H 'Content-Type: application/json' --data-raw '{" + '"command":"show disk usage"' + "}'",
    "curl -sS '" + baseUrl + "/commands/<id>' -H " + AUTH,
  ];
}

export interface ApiKeyCreateFlags {
  scope?: string[];
  expires?: string;
}

export function apiKeyCreate(name: string, flags: ApiKeyCreateFlags, options: ApiCommandOptions = {}): number {
  const scopes = flags.scope ?? [];
  if (scopes.length === 0) {
    console.error(chalk.red('✗ Give at least one --scope: ' + API_SCOPES.join(', ')));
    console.error(chalk.gray('  e.g. vigyl api-key create "ci" --scope commands:run --scope commands:read'));
    return 1;
  }
  let days: number | undefined;
  if (flags.expires !== undefined) {
    const raw = flags.expires.trim();
    days = DIGITS.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(days) || days < 1 || days > MAX_API_KEY_EXPIRY_DAYS) {
      console.error(chalk.red('✗ --expires is a whole number of days, 1 to ' + MAX_API_KEY_EXPIRY_DAYS + '.'));
      return 1;
    }
  }
  const found = withConfig(options);
  if (found === undefined) return 1;
  const { config, store } = found;

  let created;
  try {
    created = store.create({ name, scopes, ...(days === undefined ? {} : { expiresInDays: days }) });
  } catch (err) {
    console.error(chalk.red('✗ ' + (err as Error).message));
    return 1;
  }
  const { key, record } = created;
  const base = apiBaseUrl(config);

  console.log(chalk.green(NL + '✓ API key created'));
  console.log('  Name:    ' + chalk.white(record.name));
  console.log('  ID:      ' + chalk.white(record.id));
  console.log('  Scopes:  ' + chalk.white(record.scopes.join(', ')));
  console.log('  Expires: ' + chalk.white(record.expiresAt ?? 'never'));
  console.log('  Key:     ' + chalk.white(key));
  console.log('');
  console.log(chalk.yellow('  Copy the key now — it is not shown again. Only its hash is stored.'));
  console.log(chalk.gray('  Anyone holding it can send requests to Vigyl on this machine (never approve them).'));
  console.log(chalk.gray('  Stored in ' + apiKeysPath(config.workspace_root)));
  console.log('');
  if (!config.api.enabled) {
    console.log(chalk.yellow('  The API server is off. Set "api": { "enabled": true } in vigyl.config.json'));
    console.log(chalk.yellow('  and restart: vigyl stop && vigyl start'));
    console.log('');
  }
  console.log(chalk.white('  Try it (base URL ' + base + '):'));
  for (const line of apiCurlExamples(base)) console.log('    ' + line);
  console.log('');
  console.log(chalk.gray('  Send the key only as Authorization: Bearer. Commands that need approval answer 202'));
  console.log(chalk.gray('  and go to your Telegram; poll GET /v1/commands/<id> for the outcome. See docs/API.md.'));
  console.log('');
  return 0;
}

function row(key: ApiKeySummary): string {
  return (
    '  ' + chalk.white(key.id) +
    '  ' + (key.expired ? chalk.red('expired') : chalk.green('active ')) +
    '  ' + chalk.gray('created ' + key.createdAt) +
    '  ' + chalk.gray('last used ' + (key.lastUsedAt ?? 'never')) +
    '  ' + chalk.gray('expires ' + (key.expiresAt ?? 'never')) +
    '  ' + key.name +
    '  [' + key.scopes.join(', ') + ']'
  );
}

export function apiKeyList(options: ApiCommandOptions = {}): number {
  const found = withConfig(options);
  if (found === undefined) return 1;
  const keys = found.store.list();
  if (keys.length === 0) {
    console.log(chalk.gray('No API keys.'));
    console.log(chalk.gray('  Run: vigyl api-key create "ci" --scope commands:run --scope commands:read'));
    return 0;
  }
  console.log(chalk.white(keys.length + ' API key(s)') + chalk.gray(found.config.api.enabled ? '' : ' (API server is off: api.enabled)'));
  console.log(chalk.gray('  ' + apiKeysPath(found.config.workspace_root)));
  console.log('');
  // Keys are never printed here: only their hashes are stored.
  for (const key of keys) console.log(row(key));
  console.log('');
  return 0;
}

export function apiKeyRevoke(id: string, options: ApiCommandOptions = {}): number {
  const clean = id?.trim() ?? '';
  if (!isApiKeyId(clean)) {
    console.error(chalk.red('✗ No API key with id ' + clean));
    console.error(chalk.gray('  See: vigyl api-key list'));
    return 1;
  }
  const found = withConfig(options);
  if (found === undefined) return 1;
  let removed: boolean;
  try {
    removed = found.store.revoke(clean);
  } catch (err) {
    console.error(chalk.red('✗ Could not write the API key file: ' + (err as Error).message));
    return 1;
  }
  if (!removed) {
    console.error(chalk.red('✗ No API key with id ' + clean));
    console.error(chalk.gray('  See: vigyl api-key list'));
    return 1;
  }
  console.log(chalk.green('✓ Revoked API key ' + clean + '. Requests with it get 401 from now on.'));
  return 0;
}

export function apiStatus(options: ApiCommandOptions = {}): number {
  const found = withConfig(options);
  if (found === undefined) return 1;
  const { config, store } = found;
  const keys = store.list();
  const active = keys.filter((key) => !key.expired).length;
  console.log(chalk.white('REST API'));
  console.log('  Enabled:  ' + (config.api.enabled ? chalk.green('yes') : chalk.yellow('no (api.enabled)')));
  console.log('  Listens:  ' + chalk.white(config.api.host + ':' + config.api.port));
  console.log('  Base URL: ' + chalk.white(apiBaseUrl(config)));
  console.log('  Limit:    ' + chalk.white(config.api.requests_per_minute + ' requests per key per minute'));
  console.log('  Keys:     ' + chalk.white(active + ' active') + chalk.gray(keys.length > active ? ', ' + (keys.length - active) + ' expired' : ''));
  const warning = apiBindingWarning(config.api.host);
  if (warning !== null) {
    console.log('');
    console.log(chalk.yellow('  ' + warning));
  }
  console.log('');
  return 0;
}
