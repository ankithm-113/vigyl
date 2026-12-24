/**
 * Expo config plugin: static Android launcher shortcuts and Google Assistant
 * App Actions for Vigyl's read-only checks (part 2, feature 68).
 *
 * It writes res/xml/vigyl_shortcuts.xml (the shortcuts and one
 * actions.intent.OPEN_APP_FEATURE capability), their labels and synonyms in
 * res/values/vigyl_shortcuts.xml, and points the main activity at them.
 *
 * Every shortcut and every App Action opens vigyl://shortcut/<id> and
 * nothing else. The app looks the id up in its fixed allow-list
 * (src/lib/shortcuts.ts) and refuses anything else, so this file can only
 * ever name a check; it cannot carry a command. Ids and labels are checked
 * here too, so a typo in app.json fails the build instead of shipping.
 *
 * Runs at prebuild time (EAS), in Node, with expo's own config-plugins.
 */
const fs = require('fs');
const path = require('path');

const ID = /^[a-z]{1,20}$/;
const LABEL = /^[A-Za-z0-9 ?.,-]{1,40}$/;
const SHORT_LABEL_MAX = 10;
const XML_NAME = 'vigyl_shortcuts';
const CAPABILITY = 'actions.intent.OPEN_APP_FEATURE';
const SCHEME = 'vigyl';

function validateShortcuts(shortcuts) {
  if (!Array.isArray(shortcuts) || shortcuts.length === 0 || shortcuts.length > 4) {
    throw new Error('withVigylShortcuts: give 1 to 4 shortcuts');
  }
  const seen = new Set();
  return shortcuts.map((shortcut) => {
    const { id, shortLabel, longLabel } = shortcut || {};
    if (typeof id !== 'string' || !ID.test(id) || seen.has(id)) throw new Error('withVigylShortcuts: bad or repeated id ' + String(id));
    if (typeof shortLabel !== 'string' || !LABEL.test(shortLabel) || shortLabel.length > SHORT_LABEL_MAX) {
      throw new Error('withVigylShortcuts: bad shortLabel for ' + id);
    }
    if (typeof longLabel !== 'string' || !LABEL.test(longLabel)) throw new Error('withVigylShortcuts: bad longLabel for ' + id);
    seen.add(id);
    return { id, shortLabel, longLabel };
  });
}

function shortcutUrl(id) {
  return SCHEME + '://shortcut/' + id;
}

function buildShortcutsXml(androidPackage, shortcuts) {
  const activity = androidPackage + '.MainActivity';
  const lines = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<shortcuts xmlns:android="http://schemas.android.com/apk/res/android">',
    '  <capability android:name="' + CAPABILITY + '">',
    '    <intent android:action="android.intent.action.VIEW" android:targetPackage="' + androidPackage + '" android:targetClass="' + activity + '">',
    '      <url-template android:value="' + SCHEME + '://shortcut/{feature}" />',
    '      <parameter android:name="feature" android:key="feature" />',
    '    </intent>',
    '  </capability>',
  ];
  for (const shortcut of validateShortcuts(shortcuts)) {
    lines.push(
      '  <shortcut android:shortcutId="' + shortcut.id + '" android:enabled="true" android:icon="@mipmap/ic_launcher"' +
        ' android:shortcutShortLabel="@string/vigyl_shortcut_' + shortcut.id + '_short"' +
        ' android:shortcutLongLabel="@string/vigyl_shortcut_' + shortcut.id + '_long">',
      '    <intent android:action="android.intent.action.VIEW" android:targetPackage="' + androidPackage + '" android:targetClass="' + activity + '" android:data="' + shortcutUrl(shortcut.id) + '" />',
      '    <capability-binding android:key="' + CAPABILITY + '">',
      '      <parameter-binding android:key="feature" android:value="@array/vigyl_shortcut_' + shortcut.id + '_synonyms" />',
      '    </capability-binding>',
      '  </shortcut>',
    );
  }
  lines.push('</shortcuts>', '');
  return lines.join(String.fromCharCode(10));
}

function buildValuesXml(shortcuts) {
  const lines = ['<?xml version="1.0" encoding="utf-8"?>', '<resources>'];
  for (const shortcut of validateShortcuts(shortcuts)) {
    lines.push(
      '  <string name="vigyl_shortcut_' + shortcut.id + '_short">' + shortcut.shortLabel + '</string>',
      '  <string name="vigyl_shortcut_' + shortcut.id + '_long">' + shortcut.longLabel + '</string>',
      '  <string-array name="vigyl_shortcut_' + shortcut.id + '_synonyms">',
      '    <item>' + shortcut.shortLabel + '</item>',
      '    <item>' + shortcut.longLabel + '</item>',
      '  </string-array>',
    );
  }
  lines.push('</resources>', '');
  return lines.join(String.fromCharCode(10));
}

function addShortcutsMetaData(manifest) {
  const application = manifest.manifest.application && manifest.manifest.application[0];
  const activity = application && (application.activity || []).find((item) => item.$ && item.$['android:name'] === '.MainActivity');
  if (!activity) throw new Error('withVigylShortcuts: no .MainActivity in AndroidManifest.xml');
  const metaData = (activity['meta-data'] = activity['meta-data'] || []);
  const name = 'android.app.shortcuts';
  const existing = metaData.find((item) => item.$ && item.$['android:name'] === name);
  const entry = { $: { 'android:name': name, 'android:resource': '@xml/' + XML_NAME } };
  if (existing) existing.$ = entry.$;
  else metaData.push(entry);
  return manifest;
}

function withVigylShortcuts(config, options) {
  const { withAndroidManifest, withDangerousMod } = require('expo/config-plugins');
  const shortcuts = validateShortcuts(options && options.shortcuts);
  const androidPackage = config.android && config.android.package;
  if (typeof androidPackage !== 'string' || androidPackage === '') throw new Error('withVigylShortcuts: android.package is required');

  config = withAndroidManifest(config, (mod) => {
    addShortcutsMetaData(mod.modResults);
    return mod;
  });
  config = withDangerousMod(config, ['android', async (mod) => {
    const res = path.join(mod.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res');
    fs.mkdirSync(path.join(res, 'xml'), { recursive: true });
    fs.mkdirSync(path.join(res, 'values'), { recursive: true });
    fs.writeFileSync(path.join(res, 'xml', XML_NAME + '.xml'), buildShortcutsXml(androidPackage, shortcuts));
    fs.writeFileSync(path.join(res, 'values', XML_NAME + '.xml'), buildValuesXml(shortcuts));
    return mod;
  }]);
  return config;
}

module.exports = withVigylShortcuts;
module.exports.validateShortcuts = validateShortcuts;
module.exports.buildShortcutsXml = buildShortcutsXml;
module.exports.buildValuesXml = buildValuesXml;
module.exports.addShortcutsMetaData = addShortcutsMetaData;
