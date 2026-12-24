import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { flagChangeTools, flagToolRisks } from './flag-tools';
import { httpsBase, isProductionEnvironment } from './flags';

describe('feature-flag rules', () => {
  it('reads production from the words of any name, or the operator list', () => {
    for (const name of ['production', 'prod', 'PRD', 'eu-prod-1', 'Live EU', 'prod_west']) {
      assert.equal(isProductionEnvironment([name], {}), true, name);
    }
    for (const name of ['staging', 'dev', 'product-demo', 'preview', 'deliver', 'olive']) {
      assert.equal(isProductionEnvironment([name], {}), false, name);
    }
    assert.equal(isProductionEnvironment(['main'], { FLAG_PRODUCTION_ENVIRONMENTS: 'Main, eu' }), true);
    assert.equal(isProductionEnvironment(['env-a', 'Production'], {}), true, 'the display name counts');
  });

  it('allows only https base URLs without credentials or query', () => {
    assert.equal(httpsBase('https://x.example.com/a/', 'V'), 'https://x.example.com/a');
    assert.equal(httpsBase(undefined, 'V', 'https://cloud.example.com'), 'https://cloud.example.com');
    for (const bad of ['http://x.example.com', 'https://u:p@x.example.com', 'https://x.example.com/?a=1', 'not a url']) {
      assert.throws(() => httpsBase(bad, 'V'), (err: Error) => err.message.startsWith('V ') && !err.message.includes(bad), bad);
    }
    assert.throws(() => httpsBase(undefined, 'V'), /V is not set/);
  });

  it('gives every server the same five tools and three change tools', () => {
    assert.deepEqual(Object.values(flagToolRisks('x')), ['read', 'read', 'write', 'destructive', 'destructive']);
    assert.deepEqual(flagChangeTools('x'), ['x_toggle_flag', 'x_toggle_flag_production', 'x_rollback_flag']);
  });
});
