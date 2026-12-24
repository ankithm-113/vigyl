/**
 * Shared by the relay's tests only (excluded from nothing at build time, but
 * imported by no production module).
 */
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';

export const signingKey = randomBytes(32).toString('hex');

export type Outcome = { socket: WebSocket } | { status: number };

// A frame can arrive in the same chunk as the upgrade response, before a
// listener added after 'open' exists: every socket queues from creation.
interface Queue { items: string[]; waiters: Array<(value: string) => void>; sink?: (value: string) => void }
const queues = new WeakMap<WebSocket, Queue>();

function track(socket: WebSocket): void {
  const queue: Queue = { items: [], waiters: [] };
  queues.set(socket, queue);
  socket.on('message', (data) => {
    if (queue.sink) return queue.sink(String(data));
    const waiter = queue.waiters.shift();
    if (waiter) waiter(String(data));
    else queue.items.push(String(data));
  });
}

/** Open a socket; resolves with it once open, or with the HTTP status that refused it. */
export function dial(url: string, options: { headers?: Record<string, string>; protocols?: string[] } = {}): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options.protocols ?? [], { headers: options.headers ?? {} });
    track(socket);
    socket.once('open', () => resolve({ socket }));
    socket.once('unexpected-response', (_request, response) => {
      resolve({ status: response.statusCode ?? 0 });
      socket.terminate();
    });
    socket.once('error', (err) => reject(err));
  });
}

export function opened(outcome: Outcome): WebSocket {
  if (!('socket' in outcome)) throw new Error('expected an open socket, got HTTP ' + outcome.status);
  return outcome.socket;
}

export function closed(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    if (socket.readyState === 3) return resolve({ code: 1006, reason: '' });
    socket.once('close', (code, reason) => resolve({ code, reason: String(reason) }));
  });
}

export function nextMessage(socket: WebSocket, ms = 5_000): Promise<string> {
  const queue = queues.get(socket);
  if (!queue) throw new Error('socket was not opened with dial()');
  const ready = queue.items.shift();
  if (ready !== undefined) return Promise.resolve(ready);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no message within ' + ms + ' ms')), ms);
    queue.waiters.push((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

/** From now on every frame, queued ones first, goes to `sink`. */
export function drain(socket: WebSocket, sink: (value: string) => void): void {
  const queue = queues.get(socket);
  if (!queue) throw new Error('socket was not opened with dial()');
  queue.sink = sink;
  for (const item of queue.items.splice(0)) sink(item);
}

export async function waitFor(check: () => boolean, what: string, ms = 8_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out waiting for ' + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
