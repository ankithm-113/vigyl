#!/usr/bin/env node
'use strict';
// Prints each package's test counts from the file run-node-tests.js writes
// (packages/<name>/test-dist/node-test-counts.json), and adds them to the
// GitHub job summary when there is one. These are the numbers to compare with
// a local run: unlike the log, they cannot be cut short without the test run
// itself failing. Usage: node scripts/test-counts.js [<package dir name>]...

const fs = require('node:fs');
const path = require('node:path');

const NL = String.fromCharCode(10);
const root = path.resolve(__dirname, '..');
const pkgsDir = path.join(root, 'packages');
const wanted = process.argv.slice(2);
const names = wanted.length > 0 ? wanted : fs.readdirSync(pkgsDir).sort();

const lines = [];
for (const dir of names) {
  const pkgJson = path.join(pkgsDir, dir, 'package.json');
  if (!fs.existsSync(pkgJson)) continue;
  const pkg = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
  if (!Object.values(pkg.scripts || {}).some((s) => String(s).includes('run-node-tests.js'))) continue;
  const countsFile = path.join(pkgsDir, dir, 'test-dist', 'node-test-counts.json');
  let text;
  try {
    const report = JSON.parse(fs.readFileSync(countsFile, 'utf8'));
    const t = report.totals || {};
    const files = Object.values(report.files || {}).filter((e) => e.summary).length;
    text = 'tests ' + t.tests + ', pass ' + t.pass + ', fail ' + t.fail + ', cancelled ' + t.cancelled +
      ', skipped ' + t.skipped + ' (' + files + ' files summarised)';
  } catch {
    text = 'no counts: the node tests did not run or did not finish';
  }
  lines.push(pkg.name + ': ' + text);
}

for (const line of lines) process.stdout.write(line + NL);
if (process.env.GITHUB_STEP_SUMMARY) {
  const title = process.env.TEST_COUNTS_TITLE || 'Test counts';
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## ' + title + NL + NL + lines.map((l) => '- ' + l).join(NL) + NL);
}
