import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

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
    assert.equal(expo.version, '1.6.0');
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

  it('every plugin is a package the app depends on', () => {
    const pkg = record(JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')));
    const dependencies = record(pkg.dependencies);
    const plugins = expo.plugins;
    assert.ok(Array.isArray(plugins));
    for (const entry of plugins) {
      const name = Array.isArray(entry) ? entry[0] : entry;
      assert.ok(typeof name === 'string' && name in dependencies, name + ' must be a dependency');
    }
  });
});
