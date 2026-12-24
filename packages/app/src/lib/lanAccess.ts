import type { Workspace } from './storage';

/**
 * Board task 12: the app talks plain ws:// (no TLS). That is harmless to a
 * daemon on this device, but to any other host it sends commands and output
 * across the network in the clear, so the user must say yes once, per server.
 *
 * True only for addresses that never leave the device: localhost,
 * 127.0.0.0/8 and ::1. Same rule as the daemon's isLoopbackHost.
 */
export function isLoopbackHost(host: string): boolean {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (h === 'localhost') return true;
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  const v4 = h.startsWith('::ffff:') ? h.slice('::ffff:'.length) : h;
  const parts = v4.split('.');
  if (parts.length !== 4) return false;
  const numeric = parts.every((p) => p.length > 0 && p.length <= 3 && [...p].every((c) => c >= '0' && c <= '9') && Number(p) <= 255);
  // 127.0.0.0/8 is loopback; '127.0.0.1.example.com' has more than four parts.
  return numeric && parts[0] === '127';
}

/**
 * Whether connecting to this workspace needs the user's go-ahead first. The
 * go-ahead names the host it was given for, so a server whose host was edited
 * asks again.
 */
export function needsPlaintextConfirmation(workspace: Workspace): boolean {
  // A relay server is still asked about: until the daemon has handed this
  // device a relay credential, the client pairs over host:port (wsClient.ts).
  return !isLoopbackHost(workspace.host) && workspace.plaintextConfirmedHost !== workspace.host;
}
