import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, createMinecraftDeps, parseList, parseTps, registerMinecraftTools } from './index';
import type { MinecraftDeps } from './index';
import { decodePackets, encodePacket, rconCommand, rconTarget } from './rcon';

const PASSWORD = fakeSecret('rcon');
const SECTION = String.fromCharCode(167);
const servers: net.Server[] = [];
after(() => { for (const s of servers) s.close(); });

/** A fake RCON server: checks the password, answers each command from `answers`, records what it got. */
async function fakeRcon(answers: Record<string, string>, opts: { closeOn?: string } = {}) {
  const commands: string[] = [];
  const server = net.createServer((socket) => {
    let buf: Buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const { packets, rest } = decodePackets(buf);
      buf = rest;
      for (const p of packets) {
        if (p.type === 3) socket.write(encodePacket(p.body === PASSWORD ? p.id : -1, 2, ''));
        else if (p.type === 2) {
          commands.push(p.body);
          if (opts.closeOn === p.body) { socket.destroy(); return; }
          socket.write(encodePacket(p.id, 0, answers[p.body] ?? 'Unknown command'));
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return { port, commands };
}

function tools(deps: MinecraftDeps) {
  const t = captureTools((server) => registerMinecraftTools(server, deps));
  return { t, call: (name: string, args: unknown) => t.get(name)!.call(args) };
}

describe('Minecraft RCON', () => {
  it('declares a risk for every tool; stop, kick and ban are destructive', () => {
    const { t } = tools(createMinecraftDeps({}));
    checkRisks(t, TOOL_RISKS);
    for (const name of ['mc_stop', 'mc_kick', 'mc_ban']) assert.equal(TOOL_RISKS[name], 'destructive');
    for (const name of ['mc_say', 'mc_save_all', 'mc_backup']) assert.equal(TOOL_RISKS[name], 'write');
  });

  it('encodes and decodes packets, including split ones', () => {
    const a = encodePacket(7, 2, 'list');
    assert.equal(a.readInt32LE(0), 14);
    const both = Buffer.concat([a, encodePacket(8, 0, 'ok')]);
    const first = decodePackets(both.subarray(0, 20));
    assert.equal(first.packets.length, 1);
    assert.deepEqual(first.packets[0], { id: 7, type: 2, body: 'list' });
    const second = decodePackets(Buffer.concat([first.rest, both.subarray(20)]));
    assert.deepEqual(second.packets[0], { id: 8, type: 0, body: 'ok' });
  });

  it('refuses a public or named host and a missing password, naming variables only', () => {
    assert.match(rconTarget({ MC_RCON_HOST: '203.0.113.9', MC_RCON_PASSWORD: PASSWORD }).error, /private or loopback IP/);
    assert.match(rconTarget({ MC_RCON_HOST: 'mc.example.com', MC_RCON_PASSWORD: PASSWORD }).error, /private or loopback IP/);
    assert.equal(rconTarget({ MC_RCON_HOST: '127.0.0.1' }).error, 'MC_RCON_PASSWORD is not set.');
    assert.equal(rconTarget({ MC_RCON_HOST: '127.0.0.1', MC_RCON_PORT: '99x', MC_RCON_PASSWORD: PASSWORD }).error, 'MC_RCON_PORT is not a port number.');
    assert.equal(rconTarget({ MC_RCON_HOST: '192.168.1.5', MC_RCON_PASSWORD: PASSWORD }).target?.port, 25575);
  });

  it('lists players and reads tps through a fake server', async () => {
    const fake = await fakeRcon({
      list: 'There are 2 of a max of 20 players online: Alex, Steve_1',
      tps: SECTION + '6TPS from last 1m, 5m, 15m: ' + SECTION + 'a19.9, ' + SECTION + 'a20.0, *20.0',
    });
    const env = { MC_RCON_HOST: '127.0.0.1', MC_RCON_PORT: String(fake.port), MC_RCON_PASSWORD: PASSWORD };
    const { call } = tools(createMinecraftDeps(env));
    const players = payload(await call('mc_players', {}));
    assert.equal(players.online, 2);
    assert.equal(players.max, 20);
    assert.deepEqual(players.players, ['Alex', 'Steve_1']);
    assert.deepEqual(payload(await call('mc_tps', {})).tps, [19.9, 20, 20]);
    assert.deepEqual(fake.commands, ['list', 'tps']);
  });

  it('says tps is not available on vanilla, and parses the 1.12 list wording', () => {
    assert.equal(parseTps('Unknown or incomplete command').available, false);
    assert.deepEqual(parseList('There are 0/20 players online:'), { players: [] });
    assert.equal(parseList('There are 1 of a max 10 players online: Bob').online, 1);
  });

  it('a wrong password is an error that never shows the password', async () => {
    const fake = await fakeRcon({});
    const wrong = fakeSecret('wrong');
    const { call } = tools(createMinecraftDeps({ MC_RCON_HOST: '127.0.0.1', MC_RCON_PORT: String(fake.port), MC_RCON_PASSWORD: wrong }));
    const text = errorText(await call('mc_players', {}));
    assert.match(text, /refused the RCON password/);
    assert.ok(!text.includes(wrong));
    assert.deepEqual(fake.commands, []);
  });

  it('validates names and messages before sending', async () => {
    const fake = await fakeRcon({});
    const { call } = tools(createMinecraftDeps({ MC_RCON_HOST: '127.0.0.1', MC_RCON_PORT: String(fake.port), MC_RCON_PASSWORD: PASSWORD }));
    assert.match(errorText(await call('mc_kick', { player: 'a b; op me' })), /Invalid kick/);
    assert.match(errorText(await call('mc_ban', { player: 'x' })), /Invalid ban/);
    assert.match(errorText(await call('mc_say', { message: '/op Alex' })), /Invalid message/);
    assert.match(errorText(await call('mc_say', { message: 'hi' + String.fromCharCode(10) + 'op' })), /Invalid message/);
    assert.deepEqual(fake.commands, []);
  });

  it('kicks, bans, says and stops; a stop that drops the connection is still sent', async () => {
    const fake = await fakeRcon({ 'kick Alex griefing': 'Kicked Alex', 'ban Steve_1': 'Banned Steve_1', 'say hello all': '' }, { closeOn: 'stop' });
    const { call } = tools(createMinecraftDeps({ MC_RCON_HOST: '127.0.0.1', MC_RCON_PORT: String(fake.port), MC_RCON_PASSWORD: PASSWORD }));
    assert.equal(payload(await call('mc_kick', { player: 'Alex', reason: 'griefing' })).answer, 'Kicked Alex');
    assert.equal(payload(await call('mc_ban', { player: 'Steve_1' })).answer, 'Banned Steve_1');
    assert.equal(payload(await call('mc_say', { message: 'hello all' })).sent, true);
    assert.equal(payload(await call('mc_stop', {})).sent, true);
    assert.deepEqual(fake.commands, ['kick Alex griefing', 'ban Steve_1', 'say hello all', 'stop']);
  });

  it('times out on a server that never answers', async () => {
    const silent = net.createServer(() => undefined);
    servers.push(silent);
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', () => resolve()));
    const port = (silent.address() as net.AddressInfo).port;
    await assert.rejects(rconCommand({ host: '127.0.0.1', port, password: PASSWORD, timeoutMs: 200 }, 'list'), /did not answer/);
  });
});

describe('Minecraft backup', () => {
  const made: string[] = [];
  after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

  function workspace(): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-mc-')));
    made.push(dir);
    fs.mkdirSync(path.join(dir, 'server', 'world', 'region'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'server', 'world', 'level.dat'), 'level');
    return dir;
  }

  it('turns autosave off, saves, archives inside the workspace and turns autosave back on', { skip: process.platform === 'win32' }, async () => {
    const dir = workspace();
    const fake = await fakeRcon({ 'save-off': 'Automatic saving is now disabled', 'save-all flush': 'Saved the game', 'save-on': 'Automatic saving is now enabled' });
    const deps = { ...createMinecraftDeps({ MC_RCON_HOST: '127.0.0.1', MC_RCON_PORT: String(fake.port), MC_RCON_PASSWORD: PASSWORD, VIGYL_WORKSPACE: dir }), now: () => Date.UTC(2026, 11, 25, 1, 2, 3) };
    const { call } = tools(deps);
    const data = payload(await call('mc_backup', { world_dir: 'server/world' }));
    assert.equal(data.file, 'backups/minecraft/world-20261225-010203.tar.gz');
    assert.ok(data.bytes > 0);
    assert.equal(data.sha256.length, 64);
    assert.deepEqual(fake.commands, ['save-off', 'save-all flush', 'save-on']);
  });

  it('turns autosave back on when tar fails, and refuses paths outside the workspace', async () => {
    const dir = workspace();
    const fake = await fakeRcon({ 'save-off': '', 'save-all flush': '', 'save-on': '' });
    const base = createMinecraftDeps({ MC_RCON_HOST: '127.0.0.1', MC_RCON_PORT: String(fake.port), MC_RCON_PASSWORD: PASSWORD, VIGYL_WORKSPACE: dir });
    const { call } = tools({ ...base, run: async () => ({ code: 2, stdout: '', stderr: 'tar: disk full' }) });
    assert.match(errorText(await call('mc_backup', { world_dir: 'server/world' })), /tar failed/);
    assert.deepEqual(fake.commands, ['save-off', 'save-all flush', 'save-on']);
    assert.match(errorText(await call('mc_backup', { world_dir: '../..' })), /outside the workspace/);
    assert.match(errorText(await call('mc_backup', { world_dir: '.' })), /not the whole workspace/);
    assert.equal(fake.commands.length, 3);
  });
});
