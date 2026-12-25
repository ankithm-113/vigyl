import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_IMAGE_BYTES, checkAttachment } from './imageAttach';

// Part 3 feature 164: the phone refuses what the daemon would refuse anyway.

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString('base64');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).toString('base64');

test('PNG and JPEG by their first bytes, up to 5 MB', () => {
  assert.equal(checkAttachment('image/png', PNG).ok, true);
  assert.equal(checkAttachment('image/jpeg', JPEG).ok, true);
  assert.equal(checkAttachment('image/png', JPEG).ok, false);
  assert.equal(checkAttachment('image/gif', PNG).ok, false);
  assert.equal(checkAttachment('image/png', '').ok, false);
  assert.equal(checkAttachment('image/png', PNG + '!').ok, false);
  assert.equal(checkAttachment('image/png', 'iVBORw0KGgo' + 'A'.repeat(Math.ceil(MAX_IMAGE_BYTES / 3) * 4)).ok, false);
});
