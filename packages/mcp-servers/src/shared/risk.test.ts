import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { RISKS, isRisk, riskAnnotations, riskLabel, withRisks, type Risk } from './risk';

describe('risk tags', () => {
  it('only read declares itself read-only, so only read skips approval', () => {
    assert.deepEqual(riskAnnotations('read'), { readOnlyHint: true, destructiveHint: false });
    assert.equal(riskAnnotations('write').readOnlyHint, false);
    assert.equal(riskAnnotations('write').destructiveHint, false);
    assert.equal(riskAnnotations('destructive').readOnlyHint, false);
    assert.equal(riskAnnotations('destructive').destructiveHint, true);
  });

  it('labels and checks the three risks', () => {
    assert.equal(riskLabel('destructive'), '[DESTRUCTIVE] ');
    for (const r of RISKS) assert.equal(isRisk(r), true);
    assert.equal(isRisk('admin'), false);
    assert.equal(isRisk(undefined), false);
  });

  it('withRisks refuses a tool missing from the table or bringing its own annotations, and tags the rest', () => {
    const seen: Array<{ name: string; config: { description: string; annotations?: Record<string, unknown> } }> = [];
    const risks: Record<string, Risk> = { look: 'read', change: 'write' };
    const register = withRisks<{ description: string; annotations?: Record<string, unknown> }, () => void>(
      (name, config) => { seen.push({ name, config }); },
      risks,
    );
    register('look', { description: 'Look.' }, () => undefined);
    assert.deepEqual(seen[0]?.config, { description: '[READ] Look.', annotations: { readOnlyHint: true, destructiveHint: false } });
    // An untagged tool must stop the server, not vanish quietly.
    assert.throws(() => register('untagged', { description: 'x' }, () => undefined), new RegExp('no risk in TOOL_RISKS'));
    assert.throws(() => register('toString', { description: 'x' }, () => undefined), new RegExp('no risk in TOOL_RISKS'));
    assert.throws(() => register('change', { description: 'x', annotations: { readOnlyHint: true } }, () => undefined), new RegExp('its own annotations'));
    assert.equal(seen.length, 1);
  });
});
