import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { RISKS, isRisk, riskAnnotations, riskLabel } from './risk';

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
});
