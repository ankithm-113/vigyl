#!/usr/bin/env node
// npm 11 blocks dependency install scripts, and node-pty's prebuilt
// spawn-helper ships without its execute bit, so every PTY command fails with
// "posix_spawnp failed". node-pty's own postinstall only fixes a helper built
// from source. The root package's own postinstall still runs, so it restores
// the bit here. Windows has no spawn-helper; nothing to do there.
'use strict';
const fs = require('fs');
const path = require('path');

if (process.platform === 'win32') process.exit(0);
let fixed = 0;
for (const root of [path.join(__dirname, '..', 'node_modules', 'node-pty')]) {
  const prebuilds = path.join(root, 'prebuilds');
  let dirs = [];
  try {
    dirs = fs.readdirSync(prebuilds);
  } catch {
    continue;
  }
  for (const dir of dirs) {
    const helper = path.join(prebuilds, dir, 'spawn-helper');
    try {
      const mode = fs.statSync(helper).mode;
      if ((mode & 0o111) !== 0o111) {
        fs.chmodSync(helper, mode | 0o755);
        fixed += 1;
      }
    } catch {
      // No helper for this platform.
    }
  }
}
if (fixed > 0) console.log('fix-node-pty: made ' + fixed + ' spawn-helper file(s) executable');
