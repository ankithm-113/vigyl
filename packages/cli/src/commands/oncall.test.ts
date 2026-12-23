import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { addDevice, OnCallStore, TeamManager, VigylConfigSchema } from '@vigylx/daemon';
import { oncallAdd, oncallList, oncallRemove } from './oncall';

const HOUR = 60 * 60 * 1000;
const iso = (ms: number): string => new Date(ms).toISOString();
let workspace: string;
let stateDir: string;

function options() {
  return {
    loadConfig: () => VigylConfigSchema.parse({
      workspace_root: workspace,
      telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
      openai: { api_key: 'sk-test' },
      billing: { url: 'https://billing.example' },
    }),
  };
}
function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(String.fromCharCode(10));
}
function schedule(): OnCallStore {
  return new OnCallStore({ stateDir, team: new TeamManager({ stateDir, seatLimit: () => null }) });
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-oncall-')));
  stateDir = path.join(workspace, '.vigyl');
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('vigyl oncall', () => {
  it('adds a shift as the owner, lists it as on call now, and removes it', async (t) => {
    const read = output(t);
    const phone = await addDevice(workspace, 'Ankith phone');
    assert.equal(await oncallAdd(phone.deviceId, iso(Date.now() - HOUR), iso(Date.now() + HOUR), options()), 0);
    const [shift] = schedule().shifts();
    assert.equal(shift?.createdBy, 'owner');
    assert.equal(shift?.deviceId, phone.deviceId);

    assert.equal(await oncallList(options()), 0);
    assert.match(read(), /On call now: Ankith phone/);
    assert.match(read(), new RegExp(shift!.id + '.*ON CALL NOW'));

    assert.equal(await oncallRemove(shift!.id, options()), 0);
    assert.equal(schedule().shifts().length, 0);
  });

  it('lists an empty schedule', async (t) => {
    const read = output(t);
    assert.equal(await oncallList(options()), 0);
    assert.match(read(), /On call now: nobody/);
    assert.match(read(), /Shifts: 0/);
  });

  it('refuses a device that is not on the team, a bad time and an overlap, with a reason', async (t) => {
    const read = output(t);
    const phone = await addDevice(workspace, 'phone');
    assert.equal(await oncallAdd('0123456789abcdef01234567', iso(Date.now()), iso(Date.now() + HOUR), options()), 1);
    assert.match(read(), /not on this team/);
    assert.equal(await oncallAdd(phone.deviceId, 'tomorrow', 'later', options()), 1);
    assert.match(read(), /ISO 8601/);
    assert.equal(await oncallAdd(phone.deviceId, iso(Date.now()), iso(Date.now() + 2 * HOUR), options()), 0);
    assert.equal(await oncallAdd(phone.deviceId, iso(Date.now() + HOUR), iso(Date.now() + 3 * HOUR), options()), 1);
    assert.match(read(), /overlaps/);
    assert.equal(schedule().shifts().length, 1);
  });

  it('refuses an unknown or malformed shift id', async (t) => {
    const read = output(t);
    assert.equal(await oncallRemove('sh_000000000000', options()), 1);
    assert.match(read(), /No shift/);
    assert.equal(await oncallRemove('../../etc', options()), 1);
    assert.match(read(), /not a shift id/);
  });

  it('reports a config problem instead of throwing', async (t) => {
    const read = output(t);
    const broken = { loadConfig: () => { throw new Error('boom'); } };
    assert.equal(await oncallList(broken), 1);
    assert.match(read(), /Could not read or update the on-call schedule/);
  });
});
