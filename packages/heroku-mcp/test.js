const test = require('node:test');
const assert = require('node:assert');
const { herokuWebSnapshot } = require('./index.js');

test('target 0, no web dynos -> scaled to zero', async () => {
  const mockApiGet = async (route) => {
    if (route === '/formation') return [{ type: 'web', quantity: 0 }];
    if (route === '/dynos') return [];
  };
  const res = await herokuWebSnapshot(mockApiGet);
  assert.strictEqual(res.status, 'scaled_to_zero');
  assert.strictEqual(res.target, 0);
});

test('target 2, one starting and one crashed -> show both counts', async () => {
  const mockApiGet = async (route) => {
    if (route === '/formation') return [{ type: 'web', quantity: 2 }];
    if (route === '/dynos') {
      return [
        { type: 'web', state: 'starting' },
        { type: 'web', state: 'crashed' }
      ];
    }
  };
  const res = await herokuWebSnapshot(mockApiGet);
  assert.strictEqual(res.starting, 1);
  assert.strictEqual(res.crashed, 1);
});
