#!/usr/bin/env node
/**
 * Minecraft MCP server (part 2 feature 117): players and TPS over RCON, plus
 * approved say, save-all, backups, kicks, bans and stop.
 *
 * Mod and plugin updates are out of scope: they change code on the server
 * and differ per loader (Paper, Fabric, Forge). See docs/integrations/GAME-SERVERS.md.
 */
import { SERVER_VERSION } from '../shared/version';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { VendorError, printable, runMain, toolRegistrar } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';
import {
  CLI_CHANGE_TIMEOUT_MS, CliError, childEnv, cliFailure, confinePath, resolveWorkspace, runCli, sha256File, shown,
} from '../shared/workspace-cli';
import type { CliRun } from '../shared/workspace-cli';
import { RconError, plainText, rconCommand, rconTarget } from './rcon';
import type { RconOptions } from './rcon';

const SERVER_NAME = 'vigyl-minecraft';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  mc_players: 'read',
  mc_tps: 'read',
  mc_say: 'write',
  mc_save_all: 'write',
  mc_backup: 'write',
  mc_kick: 'destructive',
  mc_ban: 'destructive',
  mc_stop: 'destructive',
});

/** Where backups go, inside the workspace. */
export const BACKUP_DIR = path.join('backups', 'minecraft');

export interface MinecraftDeps {
  /** Run one RCON command. */
  rcon: (command: string, options?: RconOptions) => Promise<string>;
  env: NodeJS.ProcessEnv;
  /** tar, through workspace-cli; tests may replace it. */
  run?: (bin: string, args: readonly string[], cwd: string) => Promise<CliRun>;
  now?: () => number;
}

export function createMinecraftDeps(env: NodeJS.ProcessEnv = process.env): MinecraftDeps {
  const { target, error } = rconTarget(env);
  return {
    env,
    rcon: (command, options) => {
      if (!target) return Promise.reject(new VendorError(error));
      return rconCommand(target, command, options);
    },
  };
}

const PLAYER = new RegExp('^[A-Za-z0-9_]{3,16}$');
const player = z.string().regex(PLAYER);
const reason = z.string().min(1).max(100).refine(printable).optional();
const message = z.string().min(1).max(200).refine(printable).refine((value) => !value.trim().startsWith('/'));
const LIST = new RegExp('There are ([0-9]+) of a max(?: of)? ([0-9]+) players online:?(.*)');

/** Parse the answer to `list`. */
export function parseList(text: string): { online?: number; max?: number; players: string[] } {
  const match = LIST.exec(plainText(text).split(NL).join(' '));
  if (!match) return { players: [] };
  const names = (match[3] ?? '').split(',').map((name) => name.trim()).filter((name) => PLAYER.test(name)).slice(0, 200);
  return { online: Number(match[1]), max: Number(match[2]), players: names };
}

const NUMBER = new RegExp('[0-9]+(?:[.][0-9]+)?', 'g');

/** Paper and Spigot answer `tps`; vanilla does not have it. */
export function parseTps(text: string): { available: boolean; tps?: number[] } {
  const clean = plainText(text);
  if (!clean.toUpperCase().includes('TPS')) return { available: false };
  const after = clean.slice(clean.indexOf(':') + 1);
  const values = (after.match(NUMBER) ?? []).slice(0, 3).map(Number).filter((n) => Number.isFinite(n));
  return values.length > 0 ? { available: true, tps: values } : { available: false };
}

function stamp(ms: number): string {
  const iso = new Date(ms).toISOString();
  return iso.slice(0, 10).split('-').join('') + '-' + iso.slice(11, 19).split(':').join('');
}

export function registerMinecraftTools(server: McpServer, deps: MinecraftDeps): void {
  const tool = toolRegistrar(server, 'Minecraft', TOOL_RISKS);
  const say = async (command: string, options?: RconOptions): Promise<string> => {
    try {
      return plainText(await deps.rcon(command, options));
    } catch (error) {
      if (error instanceof RconError) throw new VendorError(error.message);
      throw error;
    }
  };
  const none = z.object({});

  tool('mc_players', {
    title: 'Minecraft players online',
    description: 'Who is online, and the player limit (RCON `list`).',
    schema: none,
    invalid: 'This tool takes no arguments.',
  }, async () => {
    const text = await say('list');
    return dataResult('minecraft players', { ...parseList(text), raw: text.slice(0, 1000) });
  });

  tool('mc_tps', {
    title: 'Minecraft ticks per second',
    description: 'Server TPS over 1, 5 and 15 minutes where the server has a `tps` command (Paper, Spigot); 20 is healthy. Vanilla has none.',
    schema: none,
    invalid: 'This tool takes no arguments.',
  }, async () => {
    const parsed = parseTps(await say('tps'));
    return dataResult('minecraft tps', parsed.available ? parsed : { available: false, note: 'This server has no tps command (vanilla). Use a Paper or Spigot server for TPS.' });
  });

  tool('mc_say', {
    title: 'Broadcast in Minecraft',
    description: 'Send a chat message to every player (RCON `say`), at most 200 characters, never a command. Requires approval.',
    schema: z.object({ message }),
    invalid: 'Invalid message: 1-200 printable characters, not starting with /.',
  }, async ({ message: text }) => {
    await say('say ' + text);
    return dataResult('minecraft say', { sent: true });
  });

  tool('mc_save_all', {
    title: 'Save the Minecraft world',
    description: 'Write every loaded chunk to disk now (RCON `save-all`). Requires approval.',
    schema: none,
    invalid: 'This tool takes no arguments.',
  }, async () => dataResult('minecraft save-all', { answer: (await say('save-all')).slice(0, 500) }));

  tool('mc_backup', {
    title: 'Back up a Minecraft world',
    description: 'Pause autosave, save-all, archive the world directory (inside the workspace) to ' + BACKUP_DIR.split(path.sep).join('/') +
      '/<world>-<time>.tar.gz, then turn autosave back on. The game keeps running. Requires approval.',
    schema: z.object({ world_dir: z.string().min(1).max(500).refine(printable) }),
    invalid: 'Invalid world_dir: a directory inside the workspace, for example server/world.',
  }, async ({ world_dir }) => {
    let workspace: string;
    let world: string;
    try {
      workspace = resolveWorkspace(deps.env);
      world = confinePath(workspace, world_dir, 'dir', 'world_dir');
    } catch (error) {
      throw new VendorError(error instanceof CliError ? error.message : 'The world directory could not be used.');
    }
    if (world === workspace) throw new VendorError('world_dir must be the world folder, not the whole workspace.');
    const outDir = path.join(workspace, BACKUP_DIR);
    fs.mkdirSync(outDir, { recursive: true });
    const realOut = confinePath(workspace, BACKUP_DIR, 'dir', 'the backup directory');
    if (realOut === world || realOut.startsWith(world + path.sep)) throw new VendorError('The backup directory cannot be inside the world directory.');
    const file = path.join(realOut, path.basename(world) + '-' + stamp((deps.now ?? Date.now)()) + '.tar.gz');

    await say('save-off');
    let run: CliRun;
    try {
      await say('save-all flush');
      const runner = deps.run ?? ((bin, args, cwd) => runCli(bin, args, { cwd, env: childEnv(deps.env), timeoutMs: CLI_CHANGE_TIMEOUT_MS }));
      try {
        run = await runner('tar', ['-czf', file, '-C', path.dirname(world), path.basename(world)], workspace);
      } catch (error) {
        throw new VendorError(error instanceof CliError ? error.message : 'tar could not be run.');
      }
    } finally {
      // Autosave must come back on whatever happened above.
      await say('save-on').catch(() => undefined);
    }
    if (run.code !== 0) {
      fs.rmSync(file, { force: true });
      throw new VendorError(cliFailure('tar', run));
    }
    return dataResult('minecraft backup', {
      file: shown(workspace, file),
      bytes: fs.statSync(file).size,
      sha256: sha256File(file),
    });
  });

  tool('mc_kick', {
    title: 'Kick a Minecraft player',
    description: 'Disconnect one player (RCON `kick`), with an optional reason. Requires approval.',
    schema: z.object({ player, reason }),
    invalid: 'Invalid kick: player is a Minecraft name (3-16 letters, digits, _); reason up to 100 printable characters.',
  }, async ({ player: name, reason: why }) => dataResult('minecraft kick', { answer: (await say('kick ' + name + (why ? ' ' + why : ''))).slice(0, 500) }));

  tool('mc_ban', {
    title: 'Ban a Minecraft player',
    description: 'Ban one player by name (RCON `ban`) until someone pardons them. Requires approval.',
    schema: z.object({ player, reason }),
    invalid: 'Invalid ban: player is a Minecraft name (3-16 letters, digits, _); reason up to 100 printable characters.',
  }, async ({ player: name, reason: why }) => dataResult('minecraft ban', { answer: (await say('ban ' + name + (why ? ' ' + why : ''))).slice(0, 500) }));

  tool('mc_stop', {
    title: 'Stop the Minecraft server',
    description: 'Save and shut the server down (RCON `stop`): every player is disconnected, and it stays down unless a supervisor restarts it. Requires approval.',
    schema: none,
    invalid: 'This tool takes no arguments.',
  }, async () => {
    await say('stop', { closeIsSuccess: true });
    return dataResult('minecraft stop', { sent: true });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerMinecraftTools(server, createMinecraftDeps()));
}
