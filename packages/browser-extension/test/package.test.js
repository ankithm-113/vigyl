'use strict';
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { describe, it } = require('node:test');
const { buildZip, crc32 } = require('../scripts/package.js');

describe('the zip script', () => {
  it('computes the standard crc32', () => {
    assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
    if (typeof zlib.crc32 === 'function') assert.equal(crc32(Buffer.from('vigyl')), zlib.crc32(Buffer.from('vigyl')));
  });

  it('writes a stored zip whose entries read back', () => {
    const zip = buildZip([
      { name: 'manifest.json', data: Buffer.from('{}') },
      { name: 'a/b.js', data: Buffer.from('x') },
    ]);
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    const end = zip.length - 22;
    assert.equal(zip.readUInt32LE(end), 0x06054b50);
    assert.equal(zip.readUInt16LE(end + 10), 2);
    const name = zip.subarray(30, 30 + zip.readUInt16LE(26)).toString();
    assert.equal(name, 'manifest.json');
    assert.equal(zip.subarray(30 + name.length, 30 + name.length + 2).toString(), '{}');
  });

  it('is deterministic', () => {
    const entries = [{ name: 'x.txt', data: Buffer.from('same') }];
    assert.deepEqual(buildZip(entries), buildZip(entries));
  });
});
