import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { LogWatcher, alertMessage, type LogAlert } from './log-watcher';
import { AnalyzeConfigSchema } from './config';

const NL = String.fromCharCode(10);

let dir = '';
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-watch-'));
});
after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function watcherFor(file: string, options: { level?: 'error' | 'warning'; max?: number; clock?: { now: number } } = {}): {
  watcher: LogWatcher;
  sent: LogAlert[];
} {
  const sent: LogAlert[] = [];
  const clock = options.clock ?? { now: 1_000_000 };
  const watcher = new LogWatcher({
    files: [{ path: file, name: 'app', level: options.level ?? 'error' }],
    maxAlertsPerMinute: options.max ?? 3,
    notify: (alerts) => sent.push(...alerts),
    now: () => clock.now,
    pollMs: 60_000,
  });
  return { watcher, sent };
}

function fresh(name: string, content = ''): string {
  const file = path.join(dir, name + '-' + randomBytes(3).toString('hex') + '.log');
  fs.writeFileSync(file, content);
  return file;
}

describe('log watcher', () => {
  it('is off by default in the config', () => {
    const parsed = AnalyzeConfigSchema.parse({});
    assert.equal(parsed.watch.enabled, false);
    assert.deepEqual(parsed.watch.files, []);
    assert.equal(parsed.watch.max_alerts_per_minute, 3);
  });

  it('ignores what was already in the file and alerts on new error lines only', async () => {
    const file = fresh('basic', 'ERROR old news' + NL);
    const { watcher, sent } = watcherFor(file);
    await watcher.start();
    fs.appendFileSync(file, 'INFO fine' + NL + 'WARN slow' + NL + 'ERROR db down' + NL);
    await watcher.poll();
    watcher.stop();
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]?.lines, ['ERROR db down']);
    assert.equal(sent[0]?.more, 0);
    assert.ok(sent[0]?.message.startsWith('Log app: new errors'));
  });

  it('includes warnings at level warning', async () => {
    const file = fresh('warn');
    const { watcher, sent } = watcherFor(file, { level: 'warning' });
    await watcher.start();
    fs.appendFileSync(file, 'WARN disk 80%' + NL + 'INFO ok' + NL);
    await watcher.poll();
    watcher.stop();
    assert.deepEqual(sent[0]?.lines, ['WARN disk 80%']);
  });

  it('reads by byte offset: a line is reported once, a partial line when it completes', async () => {
    const file = fresh('offset');
    const { watcher, sent } = watcherFor(file, { max: 60 });
    await watcher.start();
    fs.appendFileSync(file, 'ERROR one' + NL + 'ERROR tw');
    await watcher.poll();
    await watcher.poll();
    fs.appendFileSync(file, 'o' + NL);
    await watcher.poll();
    watcher.stop();
    assert.deepEqual(sent.map((alert) => alert.lines), [['ERROR one'], ['ERROR two']]);
  });

  it('sends at most max_alerts_per_minute per file and summarises the rest', async () => {
    const file = fresh('rate');
    const clock = { now: 5_000_000 };
    const { watcher, sent } = watcherFor(file, { max: 2, clock });
    await watcher.start();
    for (let i = 0; i < 4; i++) {
      fs.appendFileSync(file, `ERROR burst ${i}a` + NL + `ERROR burst ${i}b` + NL);
      await watcher.poll();
      clock.now += 1_000;
    }
    assert.equal(sent.length, 2, 'two alerts inside the minute');
    // A quiet minute later, the held-back lines are summarised.
    clock.now += 61_000;
    await watcher.poll();
    watcher.stop();
    assert.equal(sent.length, 3);
    assert.equal(sent[2]?.lines.length, 0);
    assert.equal(sent[2]?.more, 4);
    assert.ok(sent[2]?.message.includes('4 matching lines held back'));
  });

  it('shows three lines and says "and N more" for a burst in one poll', async () => {
    const file = fresh('burst');
    const { watcher, sent } = watcherFor(file);
    await watcher.start();
    fs.appendFileSync(file, Array.from({ length: 10 }, (_u, i) => `ERROR ${i}`).join(NL) + NL);
    await watcher.poll();
    watcher.stop();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.lines.length, 3);
    assert.equal(sent[0]?.more, 7);
    assert.ok(sent[0]?.message.endsWith('and 7 more'));
  });

  it('follows a rotated file (renamed, new file at the path) from its start', async () => {
    const file = fresh('rotate', 'INFO before' + NL);
    const { watcher, sent } = watcherFor(file, { max: 60 });
    await watcher.start();
    fs.renameSync(file, file + '.1');
    fs.writeFileSync(file, 'ERROR after rotation' + NL);
    await watcher.poll();
    watcher.stop();
    assert.deepEqual(sent.map((alert) => alert.lines), [['ERROR after rotation']]);
  });

  it('starts again from 0 after truncation (copytruncate)', async () => {
    const file = fresh('truncate', 'INFO a long line that makes the offset large ' + 'x'.repeat(200) + NL);
    const { watcher, sent } = watcherFor(file, { max: 60 });
    await watcher.start();
    fs.truncateSync(file, 0);
    fs.appendFileSync(file, 'ERROR fresh' + NL);
    await watcher.poll();
    watcher.stop();
    assert.deepEqual(sent.map((alert) => alert.lines), [['ERROR fresh']]);
  });

  it('survives a missing file and picks it up when it appears', async () => {
    const file = path.join(dir, 'later-' + randomBytes(3).toString('hex') + '.log');
    const { watcher, sent } = watcherFor(file);
    await watcher.start();
    assert.deepEqual(await watcher.poll(), []);
    fs.writeFileSync(file, 'ERROR it exists now' + NL);
    await watcher.poll();
    watcher.stop();
    assert.deepEqual(sent.map((alert) => alert.lines), [['ERROR it exists now']]);
  });

  it('redacts secrets in alerts', async () => {
    const file = fresh('secret');
    const { watcher, sent } = watcherFor(file);
    await watcher.start();
    const secret = ['sk', 'proj', randomBytes(24).toString('hex')].join('-');
    fs.appendFileSync(file, `ERROR bad key ${secret}` + NL);
    await watcher.poll();
    watcher.stop();
    assert.equal(sent[0]?.message.includes(secret), false);
    assert.ok(sent[0]?.message.includes('sk-[REDACTED]'));
  });

  it('a notifier that throws does not break the watcher', async () => {
    const file = fresh('throws');
    const watcher = new LogWatcher({
      files: [{ path: file, name: 'x', level: 'error' }],
      maxAlertsPerMinute: 3,
      notify: () => {
        throw new Error('delivery down');
      },
    });
    await watcher.start();
    fs.appendFileSync(file, 'ERROR x' + NL);
    const alerts = await watcher.poll();
    watcher.stop();
    assert.equal(alerts.length, 1);
  });

  it('words a message plainly', () => {
    assert.equal(alertMessage({ path: '/x', name: 'api', level: 'error' }, ['ERROR a'], 2), ['Log api: new errors', 'ERROR a', 'and 2 more'].join(NL));
  });
});
