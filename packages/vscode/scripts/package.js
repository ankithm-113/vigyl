#!/usr/bin/env node
'use strict';
/*
 * npm run package: build a .vsix, but only with an @vscode/vsce that is
 * already installed. It is not a dependency on purpose: it pulls in native
 * code and packages with install scripts (@vscode/vsce-sign, a keyring
 * binding). Without it this prints the one command to run instead.
 * Publishing to the Marketplace is a separate, manual step (docs/VSCODE.md).
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const here = path.resolve(__dirname, '..');
const root = path.resolve(here, '..', '..');

let vsce;
try {
  vsce = path.join(path.dirname(require.resolve('@vscode/vsce/package.json', { paths: [here, root] })), 'vsce');
} catch {
  vsce = undefined;
}

if (vsce === undefined || !fs.existsSync(vsce)) {
  console.log('@vscode/vsce is not installed here, so no .vsix was built.');
  console.log('Build and package it yourself (vsce has install scripts, so it is not a dependency):');
  console.log('');
  console.log('  cd packages/vscode && npm run build && npx @vscode/vsce package --no-dependencies');
  console.log('');
  console.log('See docs/VSCODE.md.');
  process.exit(1);
}

// vsce wants a README and a LICENSE beside package.json; both are gitignored copies.
fs.copyFileSync(path.join(root, 'docs', 'VSCODE.md'), path.join(here, 'README.md'));
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(here, 'LICENSE'));
const result = spawnSync(process.execPath, [vsce, 'package', '--no-dependencies'], { cwd: here, stdio: 'inherit' });
process.exit(result.status === null ? 1 : result.status);
