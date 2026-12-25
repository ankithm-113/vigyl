import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  AuditLog,
  GENESIS_HASH,
  MAX_DETAIL_BYTES,
  audit,
  auditCommandResult,
  auditDaemonStarted,
  auditFileName,
  canonicalJson,
  clearAuditSecrets,
  configChangedKeys,
  csvCell,
  entryHash,
  parseAuditTime,
  registerAuditSecrets,
  toCsv,
  type AuditInput,
} from './audit-log';

const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const TAB = String.fromCharCode(9);

let stateDir: string;

beforeEach(() => {
  stateDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-audit-')), '.vigyl');
  fs.mkdirSync(stateDir, { recursive: true });
});
afterEach(() => {
  clearAuditSecrets();
  fs.rmSync(path.dirname(stateDir), { recursive: true, force: true });
});

function event(n: number): AuditInput {
  return { type: 'command_run', actor: 'device-' + n, target: 'echo ' + n, outcome: 'success', detail: { exitCode: 0 } };
}

function logAt(start: string, stepMs = 1000): { log: AuditLog; tick: () => void } {
  let now = Date.parse(start);
  return {
    log: new AuditLog({ stateDir, now: () => new Date(now) }),
    tick: () => {
      now += stepMs;
    },
  };
}

function fileLines(log: AuditLog, name?: string): { file: string; lines: string[] } {
  const file = path.join(log.dir, name ?? log.files()[0] ?? '');
  return { file, lines: fs.readFileSync(file, 'utf8').split(NL).filter((line) => line !== '') };
}

function writeLines(file: string, lines: string[]): void {
  fs.writeFileSync(file, lines.join(NL) + NL);
}

/** Every byte of the audit directory, for "no secret anywhere" checks. */
function everything(log: AuditLog): string {
  return fs
    .readdirSync(log.dir)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => fs.readFileSync(path.join(log.dir, name), 'utf8'))
    .join(NL);
}

describe('audit log: entries and the chain', () => {
  it('writes seq, at, type, actor, target, outcome, detail, prev and hash, chained from genesis', () => {
    const { log, tick } = logAt('2026-12-24T10:00:00Z');
    const first = log.append(event(1));
    tick();
    const second = log.append(event(2));

    assert.equal(first.seq, 1);
    assert.equal(first.prev, GENESIS_HASH);
    assert.equal(second.seq, 2);
    assert.equal(second.prev, first.hash);
    // Part 3: a command_run is caused by an agent, so it carries one beside the actor.
    assert.deepEqual(Object.keys(first).sort(), ['actor', 'agent', 'at', 'detail', 'hash', 'outcome', 'prev', 'seq', 'target', 'type']);
    const { hash, ...body } = second;
    assert.equal(entryHash(body), hash);
    assert.equal(log.files()[0], 'audit-2026-12.jsonl');
  });

  it('canonical JSON sorts keys at every level, so the hash does not depend on key order', () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: 'x' } }), '{"a":{"c":"x","d":[2,{"y":2,"z":1}]},"b":1}');
  });

  it('creates the file 0600 and the directory 0700', { skip: process.platform === 'win32' }, () => {
    const { log } = logAt('2026-12-24T10:00:00Z');
    log.append(event(1));
    assert.equal(fs.statSync(path.join(log.dir, 'audit-2026-12.jsonl')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(log.dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(log.dir, 'head.json')).mode & 0o777, 0o600);
  });

  it('only appends: earlier lines are byte-for-byte unchanged by later writes', () => {
    const { log, tick } = logAt('2026-12-24T10:00:00Z');
    log.append(event(1));
    const before = fs.readFileSync(path.join(log.dir, 'audit-2026-12.jsonl'), 'utf8');
    tick();
    log.append(event(2));
    const after = fs.readFileSync(path.join(log.dir, 'audit-2026-12.jsonl'), 'utf8');
    assert.ok(after.startsWith(before));
  });

  it('continues the chain across month files', () => {
    const { log } = logAt('2026-11-30T23:59:59Z');
    log.append(event(1));
    const december = new AuditLog({ stateDir, now: () => new Date('2026-12-01T00:00:01Z') });
    december.append(event(2));
    assert.deepEqual(december.files(), ['audit-2026-11.jsonl', 'audit-2026-12.jsonl']);
    const result = december.verify();
    assert.equal(result.ok, true);
    assert.equal(result.checked, 2);
  });

  it('never writes into an older month when the clock steps back', () => {
    new AuditLog({ stateDir, now: () => new Date('2026-12-01T00:00:01Z') }).append(event(1));
    new AuditLog({ stateDir, now: () => new Date('2026-11-30T23:59:00Z') }).append(event(2));
    const log = new AuditLog({ stateDir });
    assert.deepEqual(log.files(), ['audit-2026-12.jsonl']);
    assert.equal(log.verify().ok, true);
  });

  it('a second writer (another process, here another instance) carries on the same chain', () => {
    const a = new AuditLog({ stateDir });
    const b = new AuditLog({ stateDir });
    a.append(event(1));
    b.append(event(2));
    a.append(event(3));
    assert.deepEqual(a.entries().map((e) => e.seq), [1, 2, 3]);
    assert.equal(a.verify().ok, true);
  });
});

describe('audit log: verify finds the first break', () => {
  function fiveEntries(): AuditLog {
    const { log, tick } = logAt('2026-12-24T10:00:00Z');
    for (let n = 1; n <= 5; n++) {
      log.append(event(n));
      tick();
    }
    return log;
  }

  it('passes an untouched log', () => {
    const result = fiveEntries().verify();
    assert.equal(result.ok, true);
    assert.equal(result.checked, 5);
    assert.equal(result.lastSeq, 5);
  });

  it('reports a changed line at its seq', () => {
    const log = fiveEntries();
    const { file, lines } = fileLines(log);
    lines[2] = (lines[2] ?? '').replace('echo 3', 'echo 9');
    writeLines(file, lines);
    const result = log.verify();
    assert.equal(result.ok, false);
    assert.equal(result.break?.seq, 3);
    assert.equal(result.break?.line, 3);
    assert.match(result.break?.reason ?? '', /changed/);
    assert.equal(result.checked, 2);
  });

  it('reports one changed byte, even in the detail', () => {
    const log = fiveEntries();
    const { file, lines } = fileLines(log);
    lines[3] = (lines[3] ?? '').replace('"exitCode":0', '"exitCode":1');
    writeLines(file, lines);
    assert.equal(log.verify().break?.seq, 4);
  });

  it('reports a re-hashed entry at the next seq, whose prev no longer matches', () => {
    const log = fiveEntries();
    const { file, lines } = fileLines(log);
    const forged = JSON.parse(lines[1] ?? '{}') as Record<string, unknown>;
    forged['target'] = 'echo forged';
    delete forged['hash'];
    forged['hash'] = entryHash(forged as never);
    lines[1] = JSON.stringify(forged);
    writeLines(file, lines);
    const result = log.verify();
    assert.equal(result.break?.seq, 3);
    assert.match(result.break?.reason ?? '', /does not follow/);
  });

  it('reports a deleted line at the missing seq', () => {
    const log = fiveEntries();
    const { file, lines } = fileLines(log);
    lines.splice(1, 1);
    writeLines(file, lines);
    const result = log.verify();
    assert.equal(result.break?.seq, 2);
    assert.match(result.break?.reason ?? '', /entry 2 is missing/);
  });

  it('reports reordered lines at the first seq out of place', () => {
    const log = fiveEntries();
    const { file, lines } = fileLines(log);
    const third = lines[2] ?? '';
    lines[2] = lines[3] ?? '';
    lines[3] = third;
    writeLines(file, lines);
    const result = log.verify();
    assert.equal(result.break?.seq, 3);
    assert.match(result.break?.reason ?? '', /missing|out of order/);
  });

  it('reports entries cut off the end, from head.json', () => {
    const log = fiveEntries();
    const { file, lines } = fileLines(log);
    writeLines(file, lines.slice(0, 3));
    const result = log.verify();
    assert.equal(result.ok, false);
    assert.equal(result.break?.seq, 4);
    assert.match(result.break?.reason ?? '', /4 to 5 are missing/);
  });

  it('reports an unreadable line at its seq', () => {
    const log = fiveEntries();
    const { file, lines } = fileLines(log);
    lines[0] = '{not json';
    writeLines(file, lines);
    assert.equal(log.verify().break?.seq, 1);
  });

  it('reports a forged first entry whose prev is not genesis', () => {
    const log = fiveEntries();
    const { file, lines } = fileLines(log);
    writeLines(file, lines.slice(1));
    assert.equal(log.verify().break?.seq, 1);
  });
});

describe('audit log: no secret reaches an entry', () => {
  // Built at runtime, so no real-looking secret sits in the source.
  const licence = ['LIC', 'abcd1234', 'efgh5678', 'ijkl'].join('_');
  const openai = 'sk-' + 'proj-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
  const telegram = '1234567' + '89:' + 'AAHk2Lm3No4Pq5Rs6Tu7Vw8Xy9Za0Bc1De';
  const slack = 'xox' + 'b-' + '1111-2222-abcdefABCDEF';
  const invite = 'vgi' + '_' + 'Zx9Yw8Vu7Ts6Rq5Po4';
  const configured = 'cfg' + 'secret' + '0123456789abcdef';

  it('scrubs the licence key on disk, registered secrets, and token shapes from every field', () => {
    fs.writeFileSync(path.join(stateDir, 'license.key'), licence);
    registerAuditSecrets([configured]);
    const log = new AuditLog({ stateDir });
    log.append({
      type: 'command_run',
      actor: 'device ' + licence,
      target: 'curl -H "Authorization: Bearer ' + configured + '" https://x?token=' + configured + ' && echo ' + openai,
      outcome: 'success',
      detail: {
        licenseKey: licence,
        note: 'bot ' + telegram + ' slack ' + slack + ' invite ' + invite + ' key ' + licence,
        nested: { list: [openai, 'password=hunter2hunter2'] },
        [configured]: 'key named like a secret',
      },
    });
    const written = everything(log);
    for (const secret of [licence, openai, telegram, slack, invite, configured, 'hunter2hunter2']) {
      assert.ok(!written.includes(secret), 'leaked: ' + secret.slice(0, 6));
    }
    assert.match(written, /REDACTED/);
    assert.equal(log.verify().ok, true);
  });

  it('auditDaemonStarted registers the config secrets before anything is written', () => {
    const config = {
      telegram: { bot_token: telegram },
      openai: { api_key: openai },
      slack: { bot_token: slack },
      audit: { retention_days: 365 },
    };
    auditDaemonStarted(stateDir, config, '0.7.0');
    auditCommandResult(stateDir, 42, 'run it', {
      status: 'completed',
      command: 'echo ' + telegram + ' ' + slack,
      exitCode: 0,
      attempts: 1,
    });
    const log = new AuditLog({ stateDir });
    const written = everything(log);
    for (const secret of [openai, telegram, slack]) assert.ok(!written.includes(secret));
    assert.deepEqual(log.entries().map((e) => e.type), ['daemon_started', 'command_run']);
    assert.equal(log.entries()[1]?.actor, '42');
  });

  it('caps a detail at 1 KB and keeps a preview', () => {
    const log = new AuditLog({ stateDir });
    const entry = log.append({ type: 'command_run', actor: 'system', outcome: 'success', detail: { output: 'x'.repeat(5000) } });
    assert.equal(entry.detail['truncated'], true);
    assert.ok(Buffer.byteLength(canonicalJson(entry.detail), 'utf8') <= MAX_DETAIL_BYTES);
    assert.equal(log.verify().ok, true);
  });

  it('caps actor and target and strips control characters', () => {
    const log = new AuditLog({ stateDir });
    const entry = log.append({ type: 'command_run', actor: 'a' + NL + 'b', target: 't'.repeat(1000), outcome: 'success' });
    assert.equal(entry.actor, 'a b');
    assert.ok(entry.target.length <= 256);
  });
});

describe('audit log: CSV export', () => {
  it('neutralises cells that a spreadsheet would run as a formula', () => {
    for (const start of ['=', '+', '-', '@', TAB, CR]) {
      const cell = csvCell(start + 'HYPERLINK("http://evil","x")');
      const unquoted = cell.startsWith('"') ? cell.slice(1) : cell;
      assert.ok(unquoted.startsWith("'" + start), JSON.stringify(cell));
    }
    assert.equal(csvCell('plain'), 'plain');
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  });

  it('exports every entry with injected commands defused', () => {
    const log = new AuditLog({ stateDir });
    log.append({ type: 'command_run', actor: '=cmd|calc', target: '=1+1', outcome: 'success', detail: { x: 1 } });
    const csv = toCsv(log.entries());
    const rows = csv.split(CR + NL).filter((row) => row !== '');
    assert.equal(rows[0], 'seq,at,type,actor,target,outcome,detail,prev,hash,agent');
    assert.ok(rows[1]?.includes(",'=cmd|calc,'=1+1,"), rows[1]);
    for (const row of rows.slice(1)) {
      for (const cell of row.split(',')) assert.ok(!cell.startsWith('='), cell);
    }
  });
});

describe('audit log: list and retention', () => {
  it('filters by type, actor and time', () => {
    const { log, tick } = logAt('2026-12-01T00:00:00Z', 24 * 60 * 60 * 1000);
    log.append(event(1));
    tick();
    log.append({ type: 'device_added', actor: 'owner', target: 'abc', outcome: 'success' });
    tick();
    log.append(event(3));
    assert.equal(log.list({ type: 'device_added' }).length, 1);
    assert.equal(log.list({ actor: 'device-3' }).length, 1);
    assert.deepEqual(log.list({ since: parseAuditTime('2026-12-02') }).map((e) => e.seq), [2, 3]);
    assert.deepEqual(log.list({ until: parseAuditTime('2026-12-02', true) }).map((e) => e.seq), [1, 2]);
  });

  it('deletes month files past retention_days, keeps the newest, and verify still passes', () => {
    new AuditLog({ stateDir, now: () => new Date('2025-01-10T00:00:00Z') }).append(event(1));
    new AuditLog({ stateDir, now: () => new Date('2025-06-10T00:00:00Z') }).append(event(2));
    const now = new AuditLog({ stateDir, now: () => new Date('2026-12-24T00:00:00Z') });
    now.append(event(3));

    const removed = now.applyRetention(365);
    assert.deepEqual(removed, ['audit-2025-01.jsonl', 'audit-2025-06.jsonl']);
    assert.deepEqual(now.files(), ['audit-2026-12.jsonl']);
    const result = now.verify();
    assert.equal(result.ok, true);
    assert.equal(result.firstSeq, 3);
  });

  it('keeps a month whose last day is inside the window', () => {
    new AuditLog({ stateDir, now: () => new Date('2026-11-05T00:00:00Z') }).append(event(1));
    const log = new AuditLog({ stateDir, now: () => new Date('2026-12-24T00:00:00Z') });
    log.append(event(2));
    assert.deepEqual(log.applyRetention(30), []);
    assert.deepEqual(log.applyRetention(20), ['audit-2026-11.jsonl']);
  });

  it('never deletes the only file', () => {
    new AuditLog({ stateDir, now: () => new Date('2020-01-01T00:00:00Z') }).append(event(1));
    const log = new AuditLog({ stateDir, now: () => new Date('2026-12-24T00:00:00Z') });
    assert.deepEqual(log.applyRetention(1), []);
  });

  it('names files by UTC month', () => {
    assert.equal(auditFileName(new Date('2026-01-31T23:59:59Z')), 'audit-2026-01.jsonl');
  });
});

describe('audit(): the never-throwing wrapper', () => {
  it('logs and carries on when the directory cannot be written', () => {
    const blocked = path.join(stateDir, 'blocked');
    fs.writeFileSync(blocked, 'a file, not a directory');
    assert.doesNotThrow(() => audit(blocked, event(1)));
  });
});

describe('config_changed', () => {
  it('records a baseline first, then only the keys whose values changed, never the values', () => {
    const secret = 'sk-' + 'proj-' + 'Q'.repeat(30);
    assert.deepEqual(configChangedKeys(stateDir, { openai: { api_key: secret, model: 'a' }, provider: 'openai' }), []);
    assert.deepEqual(
      configChangedKeys(stateDir, { openai: { api_key: secret + 'x', model: 'a' }, provider: 'openai', audit: { retention_days: 30 } }),
      ['audit.retention_days', 'openai.api_key'],
    );
    const state = fs.readFileSync(path.join(stateDir, 'audit', 'config-state.json'), 'utf8');
    assert.ok(!state.includes(secret));
  });
});
