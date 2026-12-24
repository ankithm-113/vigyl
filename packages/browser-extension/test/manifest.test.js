'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');

const DIR = path.join(__dirname, '..', 'extension');
const manifest = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json'), 'utf8'));

describe('the manifest', () => {
  it('is Manifest V3 for Chrome (service worker) and Firefox (scripts, gecko id)', () => {
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.background.service_worker, 'background.js');
    assert.deepEqual(manifest.background.scripts, ['payload.js', 'background.js']);
    assert.ok(manifest.browser_specific_settings.gecko.id);
  });

  it('asks for no cookies, tabs, scripting, history or web request access, and no content scripts', () => {
    assert.deepEqual([...manifest.permissions].sort(), ['contextMenus', 'storage']);
    for (const forbidden of ['cookies', 'tabs', 'scripting', 'history', 'webRequest', 'activeTab', '<all_urls>']) {
      assert.equal(JSON.stringify(manifest).includes('"' + forbidden + '"'), false, forbidden);
    }
    assert.equal(manifest.content_scripts, undefined);
    assert.deepEqual(manifest.host_permissions, ['http://127.0.0.1/*', 'http://[::1]/*']);
  });

  it('lists the version of the repo', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    assert.equal(manifest.version, pkg.version);
  });

  it('never reads cookies or the page in its scripts', () => {
    for (const file of ['background.js', 'payload.js', 'options.js', 'result.js']) {
      const text = fs.readFileSync(path.join(DIR, file), 'utf8');
      for (const word of ['document.cookie', 'cookies.', 'executeScript', 'innerHTML', 'outerHTML', 'eval(']) {
        assert.equal(text.includes(word), false, file + ' uses ' + word);
      }
    }
  });
});
