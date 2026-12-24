/**
 * Every MCP tool declares a risk tag (Month 11 foundation, guide 2.2).
 *
 * Servers are found by listing src/, not from a hand-kept list, so a server
 * added later without TOOL_RISKS (or with a tool missing from it) fails here.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { isRisk, riskAnnotations, riskLabel, type Risk } from './risk';

interface Registered {
  name: string;
  config: { description: string; annotations?: Record<string, unknown> };
}

/** Compiled tests run from test-dist/shared; the sources are in src/. */
const SRC = path.resolve(__dirname, '..', '..', 'src');
const COMPILED = path.resolve(__dirname, '..');

/** Arguments after the server, for servers whose registration reads them. */
const EXTRA_ARGS: Record<string, unknown[]> = {
  pagerduty: [{ env: {} }],
};

/** Stands in for an API client: registration must not call it. */
const notCalled = async (): Promise<never> => {
  throw new Error('a dependency was called while registering tools');
};

function serverDirs(): string[] {
  return fs
    .readdirSync(SRC, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== 'shared')
    .filter((entry) => fs.existsSync(path.join(SRC, entry.name, 'index.ts')))
    .map((entry) => entry.name)
    .sort();
}

function record(dir: string): { risks: Readonly<Record<string, Risk>>; tools: Registered[] } {
  const mod = require(path.join(COMPILED, dir, 'index')) as Record<string, unknown>;
  const risks = mod.TOOL_RISKS as Readonly<Record<string, Risk>> | undefined;
  assert.ok(risks && typeof risks === 'object', dir + ' must export TOOL_RISKS');

  const registers = Object.keys(mod).filter((key) => /^register[A-Za-z0-9]*Tools$/.test(key));
  assert.equal(registers.length, 1, dir + ' must export exactly one register...Tools function');
  const register = mod[registers[0]!] as (...args: unknown[]) => void;

  const tools: Registered[] = [];
  const fake = {
    registerTool(name: string, config: Registered['config']) {
      tools.push({ name, config });
    },
  };
  register(fake, ...(EXTRA_ARGS[dir] ?? [notCalled]));
  return { risks, tools };
}

/** The daemon's ALWAYS_APPROVE names, read from its source so build order does not matter. */
function alwaysApprove(): string[] {
  const source = fs.readFileSync(path.resolve(SRC, '..', '..', 'daemon', 'src', 'mcp-guy.ts'), 'utf8');
  const start = source.indexOf('export const ALWAYS_APPROVE');
  assert.ok(start >= 0, 'ALWAYS_APPROVE not found in mcp-guy.ts');
  const end = source.indexOf(']);', start);
  const block = source
    .slice(start, end)
    .split(String.fromCharCode(10))
    .filter((line) => !line.trim().startsWith('//'))
    .join(' ');
  return [...block.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]!);
}

describe('every MCP tool declares a risk tag', () => {
  const dirs = serverDirs();

  it('finds the servers', () => {
    for (const known of ['aws', 'database', 'datadog', 'firebase', 'github', 'pagerduty', 'railway', 'supabase', 'vercel']) {
      assert.ok(dirs.includes(known), known);
    }
  });

  for (const dir of dirs) {
    it(dir + ': every registered tool has a risk, and its annotations come from it', () => {
      const { risks, tools } = record(dir);
      assert.ok(tools.length > 0, dir + ' registered no tools');
      for (const tool of tools) {
        const risk = risks[tool.name];
        assert.ok(isRisk(risk), dir + '/' + tool.name + ' has no TOOL_RISKS entry');
        assert.deepEqual(tool.config.annotations, riskAnnotations(risk), tool.name);
        assert.ok(tool.config.description.startsWith(riskLabel(risk)), tool.name + ' description lacks its risk label');
      }
      const registered = new Set(tools.map((tool) => tool.name));
      for (const name of Object.keys(risks)) assert.ok(registered.has(name), dir + ': TOOL_RISKS names unknown tool ' + name);
    });
  }

  it('no tool the daemon always approves is tagged read', () => {
    const names = alwaysApprove();
    assert.ok(names.length >= 9, 'parsed ' + names.length + ' ALWAYS_APPROVE names');
    const all = new Map<string, Risk>();
    for (const dir of dirs) for (const [name, risk] of Object.entries(record(dir).risks)) all.set(name, risk);
    for (const name of names) {
      assert.ok(all.has(name), name + ' is in ALWAYS_APPROVE but no server tags it');
      assert.notEqual(all.get(name), 'read', name + ' is always approved but tagged read');
    }
  });
});
