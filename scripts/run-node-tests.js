#!/usr/bin/env node
'use strict';
// Runs a package's node:test suite and then proves the run reported every test.
//
// Why: the runner sometimes reported fewer tests than exist, with 0 failures
// (daemon 2451 then 2501, 2366 then 2372; CI once 683 of 709). Cause, found on
// 2026-12-25: each test file runs in a child process that sends its results
// over a pipe, and --test-force-exit ends that child with process.exit() while
// asynchronous pipe writes are still queued, so the end of the file's results
// never arrives and nothing says so. test-preload.js makes those writes
// blocking; this script is the check that a run either reports everything or
// fails:
//   - every test file under the test directory must report results;
//   - every file that uses node:test must report its per-file summary, which
//     the file's process writes last, so a cut-off stream is caught;
//   - the tests counted for each file must match that file's own summary, and
//     the total must match the runner's.
// Reporter output: the usual reporter on stdout, plus test-dist/node-test.tap
// (full TAP) and test-dist/node-test-counts.json. It prints one line
// "[test-check] <package>: N files, N tests (...)" that CI collects.
//
// Usage (from a package directory):
//   node ../../scripts/run-node-tests.js [--require <module>]... [--timeout <ms>] [<file or dir/**/*.test.js>]...
// With no pattern it runs "test-dist/**/*.test.js".

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const SCRIPTS = __dirname;
const NL = String.fromCharCode(10);
const GLOB_TAIL = '/**/*.test.js';

function fail(message) {
  process.stderr.write('[test-check] ' + message + NL);
}

function parseArgs(argv) {
  const opts = { requires: [], timeout: '120000', patterns: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--require' || arg === '-r') opts.requires.push(argv[++i]);
    else if (arg === '--timeout') opts.timeout = argv[++i];
    else opts.patterns.push(arg);
  }
  if (opts.patterns.length === 0) opts.patterns.push('test-dist' + GLOB_TAIL);
  return opts;
}

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') walk(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
      out.push(full);
    }
  }
  return out;
}

// The files the runner should run: a "<dir>/**/*.test.js" pattern is every
// .test.js under <dir>, the shape every package uses; anything else is a file.
function expectedFiles(patterns) {
  const files = [];
  for (const pattern of patterns) {
    const unix = pattern.split(path.sep).join('/');
    if (unix.endsWith(GLOB_TAIL)) walk(path.resolve(unix.slice(0, -GLOB_TAIL.length)), files);
    else if (unix.includes('*')) throw new Error('unsupported test pattern: ' + pattern);
    else files.push(path.resolve(pattern));
  }
  return [...new Set(files)].sort();
}

function packageName() {
  try {
    return JSON.parse(fs.readFileSync('package.json', 'utf8')).name || path.basename(process.cwd());
  } catch {
    return path.basename(process.cwd());
  }
}

// Whether the compiled file loads node:test (a comment naming it does not count).
const NODE_TEST_LOADS = ['require("node:test")', "require('node:test')", 'from "node:test"', "from 'node:test'", 'import("node:test")'];
function usesNodeTest(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return NODE_TEST_LOADS.some((s) => text.includes(s));
  } catch {
    return false;
  }
}

// Windows paths may differ in drive-letter case between the walk and the runner.
function key(file) {
  const full = path.resolve(file);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

function check(expected, report) {
  const problems = [];
  const files = report.files || {};
  const totals = report.totals || {};
  const seen = new Map();
  for (const [file, entry] of Object.entries(files)) {
    if (file) seen.set(key(file), entry);
  }
  const anySummary = Object.values(files).some((e) => e.summary);
  let counted = 0;
  for (const entry of Object.values(files)) counted += entry.tests;

  // A test is attributed to the file that declares it, which can be a shared
  // helper rather than the file whose process ran it, so the per-file check is
  // on each process's own summary, and the summaries must add up to the total.
  let summed = 0;
  for (const file of expected) {
    const rel = path.relative(process.cwd(), file);
    const entry = seen.get(key(file));
    if (anySummary && entry && entry.summary) {
      summed += Number(entry.summary.tests) || 0;
    } else if (anySummary && usesNodeTest(file)) {
      problems.push(rel + ': results cut short (its summary never arrived' + (entry ? '; ' + entry.tests + ' tests seen' : '') + ')');
    } else if (!entry || entry.tests === 0) {
      problems.push(rel + ': reported no results');
    } else {
      // No node:test import: the runner reports the file itself as one test.
      summed += entry.tests;
    }
  }
  if (typeof totals.tests === 'number' && totals.tests !== counted) {
    problems.push('the runner reported ' + totals.tests + ' tests, the per-test results add up to ' + counted);
  }
  if (anySummary && typeof totals.tests === 'number' && totals.tests !== summed) {
    problems.push('the runner reported ' + totals.tests + ' tests, the per-file summaries add up to ' + summed);
  }
  if (typeof totals.tests !== 'number') problems.push('the runner printed no totals');
  return { problems, counted, totals, anySummary };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const name = packageName();
  let expected;
  try {
    expected = expectedFiles(opts.patterns);
  } catch (err) {
    fail(name + ': ' + err.message);
    process.exit(1);
  }
  if (expected.length === 0) {
    fail(name + ': no test files match ' + opts.patterns.join(' '));
    process.exit(1);
  }

  const outDir = path.resolve('test-dist');
  fs.mkdirSync(outDir, { recursive: true });
  const tapFile = path.join(outDir, 'node-test.tap');
  const countsFile = path.join(outDir, 'node-test-counts.json');
  fs.rmSync(countsFile, { force: true });

  const args = ['-r', path.join(SCRIPTS, 'test-preload.js')];
  for (const mod of opts.requires) args.push('-r', mod);
  args.push(
    '--test',
    '--test-force-exit',
    '--test-timeout=' + opts.timeout,
    '--test-reporter=' + (process.stdout.isTTY ? 'spec' : 'tap'),
    '--test-reporter-destination=stdout',
    '--test-reporter=tap',
    '--test-reporter-destination=' + tapFile,
    '--test-reporter=' + pathToFileURL(path.join(SCRIPTS, 'test-count-reporter.mjs')).href,
    '--test-reporter-destination=' + countsFile,
    ...opts.patterns,
  );

  const child = spawn(process.execPath, args, { stdio: 'inherit' });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
  child.on('error', (err) => {
    fail(name + ': could not start the test runner: ' + err.message);
    process.exitCode = 1;
  });
  child.on('exit', (code, signal) => {
    let report = null;
    try {
      report = JSON.parse(fs.readFileSync(countsFile, 'utf8'));
    } catch {
      // handled below
    }
    if (!report) {
      fail(name + ': the run wrote no counts (' + countsFile + '); its results cannot be trusted');
      process.exitCode = 1;
      return;
    }
    const { problems, counted, totals, anySummary } = check(expected, report);
    const t = (k) => (typeof totals[k] === 'number' ? totals[k] : '?');
    const line = name + ': ' + expected.length + ' files, ' + counted + ' tests (pass ' + t('pass') + ', fail ' + t('fail') +
      ', cancelled ' + t('cancelled') + ', skipped ' + t('skipped') + ', todo ' + t('todo') + ')';
    if (!anySummary) fail(name + ': this Node prints no per-file summaries, so only missing files are checked');
    for (const p of problems) fail(name + ': ' + p);
    const verdict = problems.length === 0 ? 'every file reported in full' : problems.length + ' problem(s): results are incomplete';
    process.stdout.write('[test-check] ' + line + ': ' + verdict + NL);
    if (signal) process.exitCode = 1;
    else if (code !== 0) process.exitCode = code || 1;
    else if (problems.length > 0) process.exitCode = 1;
  });
}

main();
