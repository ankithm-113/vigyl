import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildImportGraph,
  buildRepoGraph,
  fileFacts,
  gitHistory,
  gitLogArgs,
  globToRegex,
  importSpecifiers,
  ownersFor,
  parseCodeowners,
  parseGitLog,
  rankSuspects,
  type GitRunner,
} from './repo-graph';

const NL = String.fromCharCode(10);
const RS = String.fromCharCode(30);
const US = String.fromCharCode(31);

function repo(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-repo-')));
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  write('.github/CODEOWNERS', ['# owners', '*           @acme/platform', '*.py        @acme/data', '/services/api/   @acme/api @carol', 'docs/**/*.md @acme/docs', 'services/api/vendor/'].join(NL));
  write('services/api/src/server.ts', ["import { load } from './config';", "import express from 'express';", "export * from './routes/index';", "const db = require('../lib/db');"].join(NL));
  write('services/api/src/config.ts', "import type { X } from './types'" + NL + 'export const load = () => 1;');
  write('services/api/src/types.ts', 'export type X = 1;');
  write('services/api/src/routes/index.ts', "import { load } from '../config.js';");
  write('services/api/lib/db.js', 'module.exports = {};');
  write('jobs/etl/main.py', ['import os, json', 'from jobs.etl import transform', 'from . import loader', 'from .helpers import clean'].join(NL));
  write('jobs/etl/transform.py', 'x = 1');
  write('jobs/etl/loader.py', 'y = 1');
  write('jobs/etl/helpers.py', 'z = 1');
  write('jobs/__init__.py', '');
  write('jobs/etl/__init__.py', '');
  write('node_modules/pkg/index.js', "require('./x')");
  return root;
}

test('CODEOWNERS globs follow the gitignore rules, and the last match wins', () => {
  const rules = parseCodeowners(['*  @all', '*.py @py', '/services/api/ @api', 'docs/**/*.md @docs', 'services/api/vendor/', 'build/ @build'].join(NL));
  assert.deepEqual(ownersFor('README.md', rules).owners, ['@all']);
  assert.deepEqual(ownersFor('jobs/etl/main.py', rules).owners, ['@py']);
  assert.deepEqual(ownersFor('services/api/src/server.ts', rules).owners, ['@api']);
  assert.deepEqual(ownersFor('other/services/api/x.ts', rules).owners, ['@all'], 'a pattern with a slash is anchored');
  assert.deepEqual(ownersFor('docs/a/b/c.md', rules).owners, ['@docs']);
  assert.deepEqual(ownersFor('docs/c.md', rules).owners, ['@docs'], '**/ matches zero directories');
  assert.deepEqual(ownersFor('services/api/vendor/lib.ts', rules).owners, [], 'an ownerless rule un-owns');
  assert.deepEqual(ownersFor('x/build/out.js', rules).owners, ['@build'], 'a slash-free directory matches at any depth');
  assert.equal(globToRegex('a?.ts').test('ab.ts'), true);
  assert.equal(globToRegex('a?.ts').test('a/.ts'), false);
  assert.equal(globToRegex('*.ts').test('src/x.ts'), true);
  assert.equal(globToRegex('src/*.ts').test('src/a/x.ts'), false, '* stays in one segment');
  assert.equal(globToRegex('file[1].txt').test('file[1].txt'), true, 'regex characters are literal');
});

test('import regexes find static, dynamic, re-export and require forms, and Python imports', () => {
  const js = importSpecifiers(["import a from 'a';", 'import { b,', '  c } from "./b";', "import './side';", "export { d } from './d';", "const e = require('./e');", "const f = await import('./f');"].join(NL), 'js');
  assert.deepEqual(js.sort(), ['./b', './d', './e', './f', './side', 'a']);
  const py = importSpecifiers(['import os, sys as system', 'from pkg.mod import thing', 'from .. import up', 'from .sib import x'].join(NL), 'py');
  assert.deepEqual(py.sort(), ['..up', '.sib', '.sib.x', 'os', 'pkg.mod', 'pkg.mod.thing', 'sys']);
});

test('the import graph resolves workspace files and skips node_modules', () => {
  const root = repo();
  const graph = buildImportGraph(root);
  assert.ok(!graph.files.some((file) => file.startsWith('node_modules/')));
  assert.deepEqual([...(graph.imports.get('services/api/src/server.ts') ?? [])].sort(), ['services/api/lib/db.js', 'services/api/src/config.ts', 'services/api/src/routes/index.ts']);
  assert.deepEqual([...(graph.importedBy.get('services/api/src/config.ts') ?? [])].sort(), ['services/api/src/routes/index.ts', 'services/api/src/server.ts']);
  assert.deepEqual([...(graph.imports.get('jobs/etl/main.py') ?? [])].sort(), ['jobs/etl/__init__.py', 'jobs/etl/helpers.py', 'jobs/etl/loader.py', 'jobs/etl/transform.py']);
});

test('git log runs through execFile with fixed arguments and parses per file', async () => {
  assert.deepEqual(gitLogArgs('/r', 30, 500, 'a.ts'), [
    '-C', '/r', '-c', 'core.quotepath=off', 'log', '--no-color', '--no-renames', '--no-merges', '--since=30.days', '-n', '500',
    '--format=%x1e%H%x1f%an%x1f%aI', '--name-only', '--', 'a.ts',
  ]);
  assert.equal(gitLogArgs('/r', 99999)[8], '--since=3650.days', 'the window is bounded');
  const output = [
    RS + ['aaaaaaaaaaaaaaaa', 'Carol', '2026-12-20T10:00:00+00:00'].join(US) + NL + NL + 'services/api/src/config.ts' + NL + 'README.md' + NL,
    RS + ['bbbbbbbbbbbbbbbb', 'Dan', '2026-11-01T10:00:00+00:00'].join(US) + NL + NL + 'services/api/src/config.ts' + NL,
  ].join('');
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const runner: GitRunner = async (file, args) => {
    calls.push({ file, args });
    return output;
  };
  const history = await gitHistory('/r', { runner });
  assert.equal(calls[0]?.file, 'git');
  assert.ok(!calls[0]?.args.some((arg) => arg.includes(';') || arg.includes('|')), 'no shell syntax: execFile, not a shell');
  const config = history?.get('services/api/src/config.ts');
  assert.equal(config?.lastAuthor, 'Carol');
  assert.equal(config?.commits, 2);
  assert.deepEqual(config?.authors, ['Carol', 'Dan']);
  assert.equal(parseGitLog('garbage').size, 0);
  const failing: GitRunner = async () => {
    throw new Error('not a git repository');
  };
  assert.equal(await gitHistory('/r', { runner: failing }), undefined);
});

test('suspects are ranked from the error output, imports, churn and the service, with the owner', async () => {
  const root = repo();
  const runner: GitRunner = async () =>
    RS + ['cccccccccccccccc', 'Carol', '2026-12-23T10:00:00+00:00'].join(US) + NL + NL + 'services/api/src/config.ts' + NL;
  const graph = await buildRepoGraph(root, {
    runner,
    services: [{ name: 'api', tier: 1, depends_on: [], runbooks: [], dashboards: [], mcp: {}, paths: ['services/api/'] }],
  });
  const suspects = rankSuspects(graph, {
    outputLines: ['TypeError: x is undefined', '    at load (' + path.join(root, 'services/api/src/config.ts') + ':2:20)', '    at Object.<anonymous> (services/api/src/server.ts:1:1)'],
    service: 'api',
    now: new Date('2026-12-25T00:00:00Z'),
  });
  assert.equal(suspects[0]?.file, 'services/api/src/config.ts');
  assert.deepEqual(suspects[0]?.owners, ['@acme/api', '@carol']);
  assert.ok(suspects[0]?.why.includes('named in the error output'));
  assert.ok(suspects[0]?.why.some((why) => why.startsWith('changed 2 day(s) ago by Carol')));
  assert.ok(suspects.some((suspect) => suspect.file === 'services/api/src/routes/index.ts' && suspect.why.some((why) => why.startsWith('imports '))));
  const facts = fileFacts(graph, 'services/api/src/config.ts');
  assert.deepEqual(facts.services, ['api']);
  assert.equal(facts.history?.lastAuthor, 'Carol');
  assert.deepEqual(fileFacts(graph, 'jobs/etl/main.py').owners, ['@acme/data']);
});
