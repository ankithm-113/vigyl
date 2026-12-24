import * as assert from 'node:assert/strict';
import * as dgram from 'node:dgram';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, payload } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, parseServers, registerSteamQueryTools, udpExchange } from './index';

const sockets: dgram.Socket[] = [];
after(() => { for (const s of sockets) s.close(); });

const cstr = (s: string) => Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]);
const head = (type: number) => Buffer.from([0xff, 0xff, 0xff, 0xff, type]);

function infoReply(): Buffer {
  return Buffer.concat([head(0x49), Buffer.from([17]), cstr('Viking Home'), cstr('Meadows'), cstr('valheim'), cstr('Valheim'),
    Buffer.from([0x60, 0x5a]), Buffer.from([3, 10, 0, 'd'.charCodeAt(0), 'l'.charCodeAt(0), 1, 0]), cstr('0.218.15')]);
}

function playerReply(): Buffer {
  const entry = (name: string, score: number, seconds: number) => {
    const nums = Buffer.alloc(8);
    nums.writeInt32LE(score, 0);
    nums.writeFloatLE(seconds, 4);
    return Buffer.concat([Buffer.from([0]), cstr(name), nums]);
  };
  return Buffer.concat([head(0x44), Buffer.from([2]), entry('Astrid', 5, 600), entry('', 0, 120)]);
}

/** A fake A2S server that demands a challenge first, like real ones. */
async function fakeA2s(mode: 'normal' | 'split' | 'silent' = 'normal') {
  const challenge = Buffer.from([1, 2, 3, 4]);
  const seen: Buffer[] = [];
  const socket = dgram.createSocket('udp4');
  sockets.push(socket);
  socket.on('message', (msg, rinfo) => {
    seen.push(msg);
    if (mode === 'silent') return;
    if (mode === 'split') { socket.send(Buffer.from([0xfe, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0]), rinfo.port, rinfo.address); return; }
    const type = msg.readUInt8(4);
    const tail = msg.subarray(msg.length - 4);
    const answered = tail.equals(challenge);
    let reply: Buffer;
    if (!answered) reply = Buffer.concat([head(0x41), challenge]);
    else reply = type === 0x54 ? infoReply() : playerReply();
    socket.send(reply, rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', () => resolve()));
  return { port: (socket.address() as AddressInfo).port, seen };
}

function tools(env: Record<string, string>, timeoutMs = 1000) {
  const t = captureTools((server) => registerSteamQueryTools(server, { env, exchange: udpExchange(timeoutMs) }));
  return { t, call: (name: string, args: unknown) => t.get(name)!.call(args) };
}

describe('Steam A2S query', () => {
  it('every tool is read only', () => {
    const { t } = tools({});
    checkRisks(t, TOOL_RISKS);
    for (const risk of Object.values(TOOL_RISKS)) assert.equal(risk, 'read');
  });

  it('parses the server list and refuses bad entries', () => {
    assert.deepEqual(parseServers('valheim=192.0.2.10:2457, Rust=game.example.com:28015').servers, [
      { name: 'valheim', host: '192.0.2.10', port: 2457 },
      { name: 'rust', host: 'game.example.com', port: 28015 },
    ]);
    assert.match(parseServers('').error, /not set/);
    assert.match(parseServers('a=b').error, /name=host:port/);
    assert.match(parseServers('a=host:99999').error, /port/);
    assert.match(parseServers('a=ho st:1').error, /host/);
    assert.match(parseServers('a=h:1,a=h:2').error, /twice/);
  });

  it('answers the challenge and reads info and players', async () => {
    const fake = await fakeA2s();
    const { call } = tools({ A2S_SERVERS: 'valheim=127.0.0.1:' + fake.port });
    const info = payload(await call('a2s_info', { server: 'valheim' }));
    assert.equal(info.name, 'Viking Home');
    assert.equal(info.map, 'Meadows');
    assert.equal(info.players, 3);
    assert.equal(info.max_players, 10);
    assert.equal(info.server_type, 'dedicated');
    assert.equal(info.os, 'linux');
    assert.equal(info.password_protected, true);
    assert.equal(info.version, '0.218.15');
    const players = payload(await call('a2s_players', { server: 'valheim' }));
    assert.equal(players.count, 2);
    assert.deepEqual(players.players[0], { name: 'Astrid', score: 5, minutes: 10 });
    assert.equal(fake.seen.length, 4);
  });

  it('only queries listed servers, refuses split answers and times out', async () => {
    const split = await fakeA2s('split');
    const silent = await fakeA2s('silent');
    const { call } = tools({ A2S_SERVERS: 'a=127.0.0.1:' + split.port + ',b=127.0.0.1:' + silent.port }, 200);
    assert.match(errorText(await call('a2s_info', { server: 'zzz' })), /No game server named zzz/);
    assert.match(errorText(await call('a2s_info', { server: '127.0.0.1' })), /Invalid server/);
    assert.match(errorText(await call('a2s_info', { server: 'a' })), /split/);
    assert.match(errorText(await call('a2s_players', { server: 'b' })), /did not answer/);
  });
});
