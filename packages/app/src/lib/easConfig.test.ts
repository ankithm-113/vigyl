import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { CHECK_IDS, READ_CHECKS, SHORTCUT_SCHEME, shortcutUrl } from './shortcuts';

function record(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function readConfig(file: string): Record<string, unknown> {
  return record(JSON.parse(readFileSync(path.join(__dirname, '..', '..', file), 'utf8')));
}

function assertNoCredentials(value: unknown): void {
  if (typeof value === 'string') {
    assert.ok(!/[a-z0-9._%+-]+@[a-z0-9.-]+[.][a-z]{2,}/i.test(value), 'Email addresses must not be in eas.json');
  } else if (Array.isArray(value)) {
    for (const item of value) assertNoCredentials(item);
  } else if (value !== null && typeof value === 'object') {
    for (const [name, child] of Object.entries(value)) {
      const normalized = name.replace(/[^a-z0-9]/gi, '');
      assert.ok(!/appleid|ascappid|appleteamid|serviceaccountkeypath|password|token|key/i.test(normalized),
        'Credential fields must not be in eas.json');
      assertNoCredentials(child);
    }
  }
}

describe('EAS configuration', () => {
  const eas = readConfig('eas.json');
  const build = record(eas.build);

  it('uses remote build versions and has the three expected profiles', () => {
    assert.deepEqual(eas.cli, { version: '>= 16.0.0', appVersionSource: 'remote' });
    assert.deepEqual(Object.keys(build).sort(), ['development', 'preview', 'production']);
    for (const variant of ['development', 'preview', 'production']) {
      assert.deepEqual(record(build[variant]).env, { APP_VARIANT: variant });
    }
  });

  it('builds a development client for internal device testing', () => {
    const profile = record(build.development);
    assert.equal(profile.developmentClient, true);
    assert.equal(profile.distribution, 'internal');
    assert.equal(record(profile.ios).simulator, false);
    assert.equal(record(profile.android).buildType, 'apk');
  });

  it('builds an internal preview for physical devices', () => {
    const profile = record(build.preview);
    assert.equal(profile.distribution, 'internal');
    assert.notEqual(profile.developmentClient, true);
    assert.equal(record(profile.ios).simulator, false);
    assert.equal(record(profile.android).buildType, 'apk');
  });

  it('builds a versioned production bundle for store submission', () => {
    const profile = record(build.production);
    assert.notEqual(profile.distribution, 'internal');
    assert.notEqual(profile.developmentClient, true);
    assert.equal(record(profile.android).buildType, 'app-bundle');
    assert.equal(profile.autoIncrement, true);
    if (profile.ios !== undefined) {
      const ios = record(profile.ios);
      assert.notEqual(ios.simulator, true);
      assert.ok(ios.buildConfiguration === undefined || ios.buildConfiguration === 'Release');
    }
  });

  it('contains no credentials or email addresses at any depth', () => {
    assertNoCredentials(eas);
  });
});

describe('Expo app configuration', () => {
  const expo = record(readConfig('app.json').expo);

  function pluginOptions(name: string): Record<string, unknown> {
    const plugins = expo.plugins;
    assert.ok(Array.isArray(plugins));
    const plugin = plugins.find((entry: unknown) => Array.isArray(entry) && entry[0] === name);
    assert.ok(Array.isArray(plugin), `${name} must be configured`);
    return record(plugin[1]);
  }

  it('keeps the app identifiers and marketing version', () => {
    assert.equal(record(expo.ios).bundleIdentifier, 'com.nulldesk.vigyl');
    assert.equal(record(expo.android).package, 'com.nulldesk.vigyl');
    assert.equal(expo.version, '2.0.1');
  });

  it('keeps remote notifications disabled', () => {
    assert.equal(pluginOptions('expo-notifications').enableRemoteNotifications, false);
  });

  it('keeps the Face ID permission text', () => {
    const permission = pluginOptions('expo-local-authentication').faceIDPermission;
    assert.ok(typeof permission === 'string' && permission.trim().length > 0);
  });

  it('configures on-device speech recognition with a microphone rationale (Month 14, voice)', () => {
    const speech = pluginOptions('expo-speech-recognition');
    assert.ok(typeof speech.microphonePermission === 'string' && /No audio is stored or sent/.test(speech.microphonePermission));
    assert.ok(typeof speech.speechRecognitionPermission === 'string' && speech.speechRecognitionPermission.trim().length > 0);
    // Android System Intelligence is the on-device recognizer.
    assert.ok(Array.isArray(speech.androidSpeechServicePackages));
    assert.ok((speech.androidSpeechServicePackages as unknown[]).includes('com.google.android.as'));
  });

  it('declares the one home-screen widget, not on the lock screen, refreshed at most every 30 minutes (Month 14)', () => {
    const widgets = pluginOptions('react-native-android-widget').widgets;
    assert.ok(Array.isArray(widgets) && widgets.length === 1);
    const widget = record(widgets[0]);
    assert.equal(widget.name, 'VigylStatus');
    assert.equal(widget.widgetCategory, 'home_screen');
    assert.equal(widget.widgetFeatures, undefined, 'no configuration activity');
    assert.ok(typeof widget.updatePeriodMillis === 'number' && widget.updatePeriodMillis >= 30 * 60 * 1000);
    assert.match(String(widget.minWidth), /^[0-9]+dp$/);
    assert.match(String(widget.minHeight), /^[0-9]+dp$/);
  });

  it('every plugin is a package the app depends on, or a local plugin file in plugins/', () => {
    const pkg = record(JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')));
    const dependencies = record(pkg.dependencies);
    const plugins = expo.plugins;
    assert.ok(Array.isArray(plugins));
    for (const entry of plugins) {
      const name = Array.isArray(entry) ? entry[0] : entry;
      assert.ok(typeof name === 'string');
      if (name.startsWith('./plugins/')) {
        assert.ok(existsSync(path.join(__dirname, '..', '..', name + '.js')), name + ' must exist');
        continue;
      }
      assert.ok(name in dependencies, name + ' must be a dependency');
    }
  });

  // Part 2 (feature 68): shortcuts and App Actions name read-only checks only.
  it('declares the vigyl:// scheme the shortcuts open', () => {
    assert.equal(expo.scheme, SHORTCUT_SCHEME);
  });

  it('the static shortcuts are exactly the allow-listed read-only checks, with the same labels', () => {
    const shortcuts = pluginOptions('./plugins/withVigylShortcuts').shortcuts;
    assert.ok(Array.isArray(shortcuts) && shortcuts.length > 0 && shortcuts.length <= 4);
    for (const entry of shortcuts) {
      const shortcut = record(entry);
      const check = READ_CHECKS.find(c => c.id === shortcut.id);
      assert.ok(check, String(shortcut.id) + ' must be on the allow-list');
      assert.equal(shortcut.shortLabel, check.shortLabel);
      assert.equal(shortcut.longLabel, check.title);
    }
  });

  it('the generated shortcuts XML opens only vigyl://shortcut/<allow-listed id>', () => {
    const plugin = require(path.join(__dirname, '..', '..', 'plugins', 'withVigylShortcuts.js')) as {
      buildShortcutsXml(pkg: string, shortcuts: unknown): string;
      buildValuesXml(shortcuts: unknown): string;
      validateShortcuts(shortcuts: unknown): unknown;
      addShortcutsMetaData(manifest: unknown): unknown;
    };
    const shortcuts = pluginOptions('./plugins/withVigylShortcuts').shortcuts;
    const xml = plugin.buildShortcutsXml('com.nulldesk.vigyl', shortcuts);
    const urls = [...xml.matchAll(new RegExp('android:(data|value)="([a-z]+://[^"]*)"', 'g'))].map(m => m[2]);
    assert.ok(urls.length >= 2);
    for (const url of urls) {
      if (url === SHORTCUT_SCHEME + '://shortcut/{feature}') continue;
      assert.ok(CHECK_IDS.some(id => url === shortcutUrl(id)), url);
    }
    assert.match(xml, /actions[.]intent[.]OPEN_APP_FEATURE/);
    assert.match(plugin.buildValuesXml(shortcuts), /Is production healthy[?]/);
    for (const bad of [[{ id: 'Deploy', shortLabel: 'x', longLabel: 'x' }], [{ id: 'health', shortLabel: '<b>', longLabel: 'x' }], [], 'x']) {
      assert.throws(() => plugin.validateShortcuts(bad));
    }
    const manifest = { manifest: { application: [{ activity: [{ $: { 'android:name': '.MainActivity' } }] }] } };
    plugin.addShortcutsMetaData(manifest);
    assert.deepEqual((manifest.manifest.application[0]!.activity[0] as Record<string, unknown>)['meta-data'],
      [{ $: { 'android:name': 'android.app.shortcuts', 'android:resource': '@xml/vigyl_shortcuts' } }]);
  });

  it('uses expo-quick-actions for the dynamic shortcuts (no install script)', () => {
    const pkg = record(JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')));
    assert.match(String(record(pkg.dependencies)['expo-quick-actions']), /^[~^]?6[.]0[.]/);
  });
});
