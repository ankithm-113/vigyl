/**
 * The API key lives only in VS Code's SecretStorage (the OS keychain behind
 * it). It is never a setting, so it cannot end up in settings.json, a synced
 * profile or a repository's .vscode folder, and every line the extension logs
 * goes through redact() first.
 */
export const SECRET_NAME = 'vigyl.apiKey';
export const KEY_PREFIX = 'vgk_';

const KEY_PATTERN = new RegExp('^' + KEY_PREFIX + '[A-Za-z0-9_-]{43}$');
const KEY_ANYWHERE = new RegExp(KEY_PREFIX + '[A-Za-z0-9_-]{6,}', 'g');

export function isApiKey(value: unknown): value is string {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

/** Any key-shaped text replaced, so a log line cannot carry one. */
export function redact(text: string, known?: string): string {
  let out = text;
  if (known !== undefined && known !== '') out = out.split(known).join(KEY_PREFIX + '…');
  return out.replace(KEY_ANYWHERE, KEY_PREFIX + '…');
}

/** The subset of vscode.SecretStorage used here. */
export interface SecretStore {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

export class KeyStore {
  constructor(private readonly secrets: SecretStore) {}

  /** The stored key, or undefined when none is stored or it is not a key. */
  async get(): Promise<string | undefined> {
    const value = await this.secrets.get(SECRET_NAME);
    return isApiKey(value) ? value : undefined;
  }

  async set(value: string): Promise<void> {
    const key = value.trim();
    if (!isApiKey(key)) throw new Error('That is not a Vigyl API key (vgk_ and 43 more characters; see vigyl api-key create).');
    await this.secrets.store(SECRET_NAME, key);
  }

  async clear(): Promise<void> {
    await this.secrets.delete(SECRET_NAME);
  }
}
