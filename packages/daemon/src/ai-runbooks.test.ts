/**
 * Part 3 feature 189: the five runbooks for agent systems in the hub. The
 * hub test checks every checksum; this checks these five are there, read
 * first, and tag every step that changes something at least as high as the
 * tool's own risk (a tool Vigyl always approves is never tagged read, and
 * a destructive tool is tagged destructive).
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { ALWAYS_APPROVE } from './mcp-guy';
import { loadHubRegistry, readHubRunbook, sha256Hex } from './runbook-hub';

const AI_RUNBOOKS = ['stuck-agent-loop', 'broken-mcp-server', 'prompt-regression', 'runaway-cost', 'poisoned-knowledge-base'];
const DESTRUCTIVE_TOOLS = new Set(['aigateway_revoke_key', 'vectordb_delete']);
const DESTRUCTIVE_SHELL = ['knowledge remove'];

function hubFile(): string {
  let root = __dirname;
  while (!fs.existsSync(path.join(root, 'runbooks', 'registry.json')) && path.dirname(root) !== root) root = path.dirname(root);
  return path.join(root, 'runbooks', 'registry.json');
}

describe('runbooks for agent systems (feature 189)', () => {
  const file = hubFile();
  const registry = loadHubRegistry(file);

  for (const name of AI_RUNBOOKS) {
    it(name + ': listed, checksum valid, LF only, reads first, every change asks', () => {
      const entry = registry.runbooks.find((e) => e.name === name);
      assert.ok(entry, name + ' is not in the hub');
      const bytes = fs.readFileSync(path.join(path.dirname(file), entry.file));
      assert.equal(sha256Hex(bytes), entry.sha256);
      assert.equal(bytes.includes(13), false, 'CR in ' + entry.file);
      const { runbook } = readHubRunbook(file, entry);
      assert.ok(runbook.steps.length >= 5);
      assert.equal(runbook.steps[0]!.tag, 'read', 'the first step reads');
      for (const step of runbook.steps) {
        if (step.action.kind === 'mcp') {
          if (ALWAYS_APPROVE.has(step.action.tool)) assert.notEqual(step.tag, 'read', name + ' step ' + step.n + ' runs ' + step.action.tool + ' as read');
          if (DESTRUCTIVE_TOOLS.has(step.action.tool)) assert.equal(step.tag, 'destructive', name + ' step ' + step.n);
        } else if (DESTRUCTIVE_SHELL.some((d) => step.action.kind === 'shell' && step.action.command.includes(d))) {
          assert.equal(step.tag, 'destructive', name + ' step ' + step.n);
        }
      }
      assert.ok(runbook.steps.at(-1)!.tag === 'read' || runbook.steps.at(-1)!.action.kind === 'mcp', 'ends with a check');
    });
  }
});
