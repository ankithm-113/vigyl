import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_IMAGE_BYTES, RELAY_IMAGE_REFUSAL, RELAY_MAX_IMAGE_BYTES, attachmentFromPick, checkAttachment } from './imageAttach';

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

test('a picked image: the type comes from its bytes, the limits are the same', () => {
  // A picker may report a converted photo under its old type.
  assert.deepEqual(attachmentFromPick({ mime: 'image/heic', base64: JPEG }), { ok: true, image: { mime: 'image/jpeg', data: JPEG } });
  assert.deepEqual(attachmentFromPick({ mime: null, base64: PNG, size: 12 }), { ok: true, image: { mime: 'image/png', data: PNG } });
  // Not PNG or JPEG bytes: the reported type stands, and is refused.
  const gif = Buffer.from('GIF89a....').toString('base64');
  assert.equal(attachmentFromPick({ mime: 'image/gif', base64: gif }).ok, false);
  assert.equal(attachmentFromPick({ mime: 'image/png', base64: null }).ok, false);
  // Over 5 MB by the picker's own size: refused before the data is looked at.
  const big = attachmentFromPick({ mime: 'image/png', base64: PNG, size: MAX_IMAGE_BYTES + 1 });
  assert.equal(big.ok, false);
  assert.equal(big.ok ? '' : big.reason, 'The image is over 5 MB.');
});

test('through the relay: up to 128 KB passes, a bigger image is refused with the relay reason', () => {
  const small = 'iVBORw0KGgo' + 'A'.repeat(Math.ceil(RELAY_MAX_IMAGE_BYTES / 3) * 4 - 12);
  const big = 'iVBORw0KGgo' + 'A'.repeat(Math.ceil(RELAY_MAX_IMAGE_BYTES / 3) * 4);
  assert.equal(checkAttachment('image/png', small, true).ok, true);
  const refused = checkAttachment('image/png', big, true);
  assert.equal(refused.ok, false);
  assert.equal(refused.ok ? '' : refused.reason, RELAY_IMAGE_REFUSAL);
  // Directly connected, the same image is fine.
  assert.equal(checkAttachment('image/png', big).ok, true);
});
