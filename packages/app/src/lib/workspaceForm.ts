import { isValidDeviceId, type RandomBytes } from './auth';
import { validateEndpoint, type Workspace } from './storage';

/**
 * Validation for the Add Server form (Days 15-16).
 *
 * The guide's form generated a device id on the phone and told the user to
 * paste it into authorized_devices.json; the daemon actually issues both the
 * id and a secret with `vigyl device add`, and checks an HMAC with that
 * secret. So the form takes both, and this decides whether they can be saved.
 *
 * Pure: the screen shows the per-field messages, and only a valid draft ever
 * reaches the workspace store (which sends the secret to SecureStore and
 * nowhere else).
 */

export interface WorkspaceDraft {
  name: string;
  host: string;
  /** As typed: a string, validated here. */
  port: string;
  deviceId: string;
  secret: string;
}

export type DraftField = keyof WorkspaceDraft;
export type FieldErrors = Partial<Record<DraftField, string>>;

export type DraftResult =
  | { ok: true; workspace: Omit<Workspace, 'id'>; secret: string }
  | { ok: false; errors: FieldErrors };

/** `vigyl device add` prints 64 hex characters; anything under 32 is not one of its secrets. */
export const MIN_SECRET_LENGTH = 32;
const MAX_SECRET_LENGTH = 256;
const MAX_NAME_LENGTH = 40;
const DIGITS = /^[0-9]{1,5}$/;
const WHITESPACE = /[ \t]/;

export function validateWorkspaceDraft(draft: WorkspaceDraft): DraftResult {
  const errors: FieldErrors = {};
  const name = draft.name.trim();
  const host = draft.host.trim();
  const portText = draft.port.trim();
  const deviceId = draft.deviceId.trim();
  // Trim the ends only: a secret copied from a terminal often carries a
  // trailing newline or space. Whitespace inside is refused below.
  const secret = draft.secret.trim();

  if (name === '') errors.name = 'Give the server a name.';
  else if (name.length > MAX_NAME_LENGTH) errors.name = 'Keep the name under ' + MAX_NAME_LENGTH + ' characters.';

  const port = DIGITS.test(portText) ? Number(portText) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.port = 'Port must be a whole number from 1 to 65535.';

  if (host === '') {
    errors.host = 'Enter the server address, e.g. 192.168.1.20.';
  } else {
    try {
      validateEndpoint(host, 8472);
    } catch {
      errors.host = 'Use a hostname or IP address only, without ws://, a port or a path.';
    }
  }

  if (deviceId === '') errors.deviceId = 'Paste the device id from `vigyl device add`.';
  else if (!isValidDeviceId(deviceId)) errors.deviceId = 'That is not a device id from `vigyl device add`.';

  if (secret === '') errors.secret = 'Paste the secret from `vigyl device add`.';
  else if (WHITESPACE.test(secret) || secret.includes(String.fromCharCode(10)) || secret.includes(String.fromCharCode(13)))
    errors.secret = 'The secret has a space or line break inside it; copy it again.';
  else if (secret.length < MIN_SECRET_LENGTH) errors.secret = 'That secret is too short to be one from `vigyl device add`.';
  else if (secret.length > MAX_SECRET_LENGTH) errors.secret = 'That secret is too long.';

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, workspace: { name, host, port, deviceId }, secret };
}

/** A new workspace id: random, and safe as a SecureStore key component. */
export function newWorkspaceId(randomBytes: RandomBytes): string {
  const bytes = randomBytes(8);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return 'ws-' + hex;
}
