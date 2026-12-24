import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { Monitor, classifyError, extractLocation, isLikelyUserFile, type ErrorContext } from './monitor';

// Built from char codes: escape sequences written into this file get
// normalised into raw bytes on save (see the note in executor.ts).
const NL = String.fromCharCode(10);
const BS = String.fromCharCode(92);

function classify(lines: readonly string[], exitCode = 1): ErrorContext {
  return classifyError(lines, exitCode);
}

describe('classifyError', () => {
  it('identifies a missing dependency', () => {
    const result = classify([
      "Error: Cannot find module 'express'",
      'Require stack:',
      '- /app/server.js',
    ]);

    assert.equal(result.type, 'dependency_missing');
    assert.equal(result.signal, 'module-not-found');
  });

  it('identifies a permission failure', () => {
    const result = classify([
      "npm ERR! Error: EACCES: permission denied, open '/usr/lib/node_modules'",
    ]);

    assert.equal(result.type, 'permission_error');
  });

  it('identifies a network failure', () => {
    const result = classify([
      'npm ERR! network request to https://registry.npmjs.org/express failed,',
      'npm ERR! reason: getaddrinfo ENOTFOUND registry.npmjs.org',
    ]);

    assert.equal(result.type, 'network_error');
  });

  it('identifies a syntax error and finds the file from a nearby line', () => {
    const result = classify([
      '/app/src/index.js:3',
      'const x = ;',
      '          ^',
      '',
      'SyntaxError: Unexpected token ;',
    ]);

    assert.equal(result.type, 'syntax_error');
    assert.equal(result.file, '/app/src/index.js');
    assert.equal(result.line, 3);
  });

  it('identifies a compile error with file, line and column', () => {
    const result = classify([
      'src/app.ts(12,5): error TS2304: Cannot find name foo.',
      'Found 1 error.',
    ]);

    assert.equal(result.type, 'build_error');
    assert.equal(result.file, 'src/app.ts');
    assert.equal(result.line, 12);
    assert.equal(result.column, 5);
  });

  it('identifies a test failure', () => {
    const result = classify([
      'FAIL src/sum.test.js',
      '  ● sum adds numbers',
      '    expect(received).toBe(expected)',
      'Tests: 1 failed, 2 passed, 3 total',
    ]);

    assert.equal(result.type, 'test_failure');
  });

  it('identifies a configuration error', () => {
    const result = classify(['Error: Missing required environment variable DATABASE_URL']);

    assert.equal(result.type, 'config_error');
  });

  it('falls back to unknown, keeping the last meaningful line', () => {
    const result = classify(['starting up', 'something went sideways', '', '   ']);

    assert.equal(result.type, 'unknown');
    assert.equal(result.signal, 'fallback');
    assert.equal(result.message, 'something went sideways');
  });

  it('describes the exit code when there is no output at all', () => {
    const result = classify([], 137);

    assert.equal(result.type, 'unknown');
    assert.match(result.message, /137/);
    assert.equal(result.exitCode, 137);
  });

  it('always carries the lines it looked at', () => {
    const lines = ['one', 'two', 'SyntaxError: bad'];
    assert.deepEqual(classify(lines).rawLines, lines);
  });
});

describe('classifyError ordering', () => {
  it('does not call a compile error a config error just because a config file is named', () => {
    // The build guide checked config third, on `text.includes('config')` plus
    // the word "error" anywhere, so any project with a vite.config.ts in its
    // error output was labelled config_error and sent for the wrong fix.
    const result = classify([
      'vite.config.ts(4,3): error TS2322: Type string is not assignable to type number.',
      'Build failed with 1 error.',
    ]);

    assert.equal(result.type, 'build_error');
    assert.equal(result.file, 'vite.config.ts');
  });

  it('treats a TS1xxx code as syntax and other TS codes as a build error', () => {
    const syntax = classify(["src/app.ts(3,1): error TS1005: ')' expected."]);
    const build = classify(['src/app.ts(9,7): error TS2345: Argument of type X.']);

    assert.equal(syntax.type, 'syntax_error');
    assert.equal(build.type, 'build_error');
  });

  it('prefers a compile error over a test failure when a test run fails to build', () => {
    const result = classify([
      'FAIL src/sum.test.ts',
      '  ● Test suite failed to run',
      'src/sum.ts(4,10): error TS2554: Expected 2 arguments, but got 1.',
    ]);

    assert.equal(result.type, 'build_error');
  });

  it('reads the last error in the output, not the first warning', () => {
    const result = classify([
      'npm WARN deprecated some-package',
      'compiling...',
      "Error: Cannot find module 'lodash'",
    ]);

    assert.equal(result.type, 'dependency_missing');
    assert.match(result.message, /lodash/);
  });
});

describe('extractLocation', () => {
  it('reads the TypeScript diagnostic format', () => {
    assert.deepEqual(extractLocation('src/app.ts(12,5): error TS2304: Cannot find name foo.'), {
      file: 'src/app.ts',
      line: 12,
      column: 5,
    });
  });

  it('reads a Python traceback frame', () => {
    assert.deepEqual(extractLocation('  File "/app/main.py", line 42'), {
      file: '/app/main.py',
      line: 42,
    });
  });

  it('reads a Node stack frame', () => {
    assert.deepEqual(extractLocation('    at Object.<anonymous> (/app/server.js:10:15)'), {
      file: '/app/server.js',
      line: 10,
      column: 15,
    });
  });

  it('reads a bare path with line and column', () => {
    assert.deepEqual(extractLocation('src/foo.ts:3:1: error Unexpected console statement'), {
      file: 'src/foo.ts',
      line: 3,
      column: 1,
    });
  });

  it('reads a Windows path with a drive letter', () => {
    const winPath = 'C:' + BS + 'proj' + BS + 'src' + BS + 'app.ts';
    const location = extractLocation(winPath + ':8:3: error');

    assert.equal(location?.file, winPath);
    assert.equal(location?.line, 8);
    assert.equal(location?.column, 3);
  });

  it('returns undefined when there is no location to find', () => {
    assert.equal(extractLocation('Build failed with 1 error.'), undefined);
    assert.equal(extractLocation(''), undefined);
  });

  it('ignores a zero or negative line number rather than reporting it', () => {
    // Guarding every capture group means a malformed location degrades to
    // "no location", never to line 0 or NaN.
    const location = extractLocation('src/app.ts(0,0): error TS1000: nope');
    assert.equal(location?.file, 'src/app.ts');
    assert.equal(location?.line, undefined);
    assert.equal(location?.column, undefined);
  });
});

describe('location filtering', () => {
  it('does not report a Node internal as the file to fix', () => {
    // Every frame here is an internal; the patch generator must be told
    // nothing rather than be pointed at a file that is not on disk.
    const result = classify([
      "Error: Cannot find module 'nope'",
      '    at Module._resolveFilename (node:internal/modules/cjs/loader:1448:15)',
      '    at Module._load (node:internal/modules/cjs/loader:1075:27)',
    ]);

    assert.equal(result.type, 'dependency_missing');
    assert.equal(result.file, undefined);
  });

  it('skips node_modules frames and reports the user file', () => {
    const result = classify([
      'SyntaxError: Unexpected token',
      '    at Object.load (/app/node_modules/some-lib/index.js:5:1)',
      '    at Object.<anonymous> (/app/src/main.js:12:3)',
    ]);

    assert.equal(result.file, '/app/src/main.js');
    assert.equal(result.line, 12);
  });
});

describe('Monitor buffering', () => {
  it('holds an incomplete trailing line until the rest of it arrives', () => {
    const monitor = new Monitor();

    monitor.feed('Building');
    assert.equal(monitor.size, 0, 'a chunk with no newline is not a line yet');

    monitor.feed(' the app' + NL);
    assert.deepEqual([...monitor.lines], ['Building the app']);
  });

  it('splits a multi-line chunk into individual lines', () => {
    const monitor = new Monitor();

    monitor.feed(['one', 'two', 'three'].join(NL) + NL);

    assert.deepEqual([...monitor.lines], ['one', 'two', 'three']);
  });

  it('flushes a held partial line on demand', () => {
    const monitor = new Monitor();

    monitor.feed('no trailing newline');
    monitor.flush();

    assert.deepEqual([...monitor.lines], ['no trailing newline']);
    monitor.flush();
    assert.equal(monitor.size, 1, 'flushing twice must not duplicate the line');
  });

  it('keeps only the most recent maxBufferLines', () => {
    const monitor = new Monitor(500);

    for (let i = 0; i < 600; i++) monitor.feedLine('line ' + i);

    assert.equal(monitor.size, 500);
    assert.equal(monitor.lines[0], 'line 100');
    assert.equal(monitor.lines[499], 'line 599');
  });

  it('truncates a single absurdly long line', () => {
    const monitor = new Monitor();

    monitor.feedLine('x'.repeat(10_000));

    const stored = monitor.lines[0];
    assert.ok(stored !== undefined);
    assert.ok(stored.length < 10_000);
  });

  it('emits each completed line', () => {
    const monitor = new Monitor();
    const seen: string[] = [];
    monitor.on('line', (line) => seen.push(line));

    monitor.feed('alpha' + NL + 'beta' + NL);

    assert.deepEqual(seen, ['alpha', 'beta']);
  });
});

describe('Monitor.onExit', () => {
  it('emits success and clears the buffer on exit code 0', () => {
    const monitor = new Monitor();
    let succeeded = false;
    monitor.on('success', () => {
      succeeded = true;
    });

    monitor.feed('all good' + NL);
    const result = monitor.onExit(0);

    assert.equal(succeeded, true);
    assert.equal(result, undefined);
    assert.equal(monitor.size, 0);
  });

  it('emits failure, returns the context, and clears the buffer', () => {
    const monitor = new Monitor();
    let emitted: ErrorContext | undefined;
    monitor.on('failure', (context) => {
      emitted = context;
    });

    monitor.feed("Error: Cannot find module 'express'" + NL);
    const returned = monitor.onExit(1);

    assert.equal(returned?.type, 'dependency_missing');
    assert.equal(emitted?.type, 'dependency_missing');
    assert.equal(monitor.size, 0);
  });

  it('flushes a partial line before classifying it', () => {
    const monitor = new Monitor();

    // No trailing newline: the process died mid-line.
    monitor.feed('SyntaxError: Unexpected end of input');
    const result = monitor.onExit(1);

    assert.equal(result?.type, 'syntax_error');
  });

  it('classifies without emitting or resetting', () => {
    const monitor = new Monitor();
    let emitted = false;
    monitor.on('failure', () => {
      emitted = true;
    });

    monitor.feed('EACCES: permission denied' + NL);
    const context = monitor.classify(1);

    assert.equal(context.type, 'permission_error');
    assert.equal(emitted, false, 'classify() must not emit');
    assert.equal(monitor.size, 1, 'classify() must not reset');
  });

  it('honours the context-lines window', () => {
    const monitor = new Monitor();

    monitor.feedLine("Error: Cannot find module 'old-and-forgotten'");
    for (let i = 0; i < 50; i++) monitor.feedLine('noise ' + i);

    // The dependency error is 51 lines back, outside a 10-line window.
    assert.equal(monitor.classify(1, 10).type, 'unknown');
    assert.equal(monitor.classify(1, 100).type, 'dependency_missing');
  });
});

// Real Node output (Node 22 and 26 print the same shape): app.js requires
// lib/cart.js, which calls a function that was never defined. Captured from a
// live run and trimmed to a short /app prefix.
const NODE_REFERENCE_ERROR = [
  '/app/lib/cart.js:5',
  '  return formatPrice(sum);',
  '  ^',
  '',
  'ReferenceError: formatPrice is not defined',
  '    at total (/app/lib/cart.js:5:3)',
  '    at Object.<anonymous> (/app/app.js:2:23)',
  '    at Module._compile (node:internal/modules/cjs/loader:1781:14)',
  '    at Object..js (node:internal/modules/cjs/loader:1913:10)',
  '    at Module.load (node:internal/modules/cjs/loader:1505:32)',
  '    at Function._load (node:internal/modules/cjs/loader:1309:12)',
  '    at wrapModuleLoad (node:internal/modules/cjs/loader:254:19)',
  '    at Function.executeUserEntryPoint [as runMain] (node:internal/modules/run_main:171:5)',
  '    at node:internal/main/run_main_module:36:49',
  '',
  'Node.js v22.24.0',
];

describe('Node runtime errors (the ReferenceError self-heal gap)', () => {
  it('classifies a ReferenceError as runtime_error with the throwing file and line', () => {
    const result = classify(NODE_REFERENCE_ERROR);

    assert.equal(result.type, 'runtime_error');
    assert.equal(result.signal, 'runtime');
    assert.equal(result.message, 'ReferenceError: formatPrice is not defined');
    assert.equal(result.file, '/app/lib/cart.js');
    assert.equal(result.line, 5);
    assert.equal(result.column, 3);
  });

  it('classifies "is not a function" as runtime_error with its location', () => {
    const result = classify([
      '/app/typeerr.js:2',
      'o.notAFunction();',
      '  ^',
      '',
      'TypeError: o.notAFunction is not a function',
      '    at Object.<anonymous> (/app/typeerr.js:2:3)',
      '    at Module._compile (node:internal/modules/cjs/loader:1968:14)',
      '',
      'Node.js v26.15.0',
    ]);

    assert.equal(result.type, 'runtime_error');
    assert.equal(result.file, '/app/typeerr.js');
    assert.equal(result.line, 2);
  });

  it('reads an ES module stack, turning the file:// URL into a path', () => {
    // A Windows file URL always carries a drive letter; one without is not a
    // Windows path at all, and fileURLToPath refuses it there (seen in CI).
    const isWindows = process.platform === 'win32';
    const base = isWindows ? 'file:///C:/app' : 'file:///app';
    const expected = isWindows ? 'C:' + path.sep + ['app', 'lib', 'esm-cart.mjs'].join(path.sep) : '/app/lib/esm-cart.mjs';
    const result = classify([
      base + '/lib/esm-cart.mjs:2',
      '  return missingHelper();',
      '  ^',
      '',
      'ReferenceError: missingHelper is not defined',
      '    at total (' + base + '/lib/esm-cart.mjs:2:3)',
      '    at ' + base + '/app.mjs:2:13',
      '    at #evaluateSync (node:internal/modules/esm/module_job:702:24)',
    ]);

    assert.equal(result.type, 'runtime_error');
    assert.equal(result.file, expected);
    assert.equal(result.line, 2);
    assert.equal(result.column, 3);
  });

  it('skips a node_modules frame in favour of the first user frame below it', () => {
    const result = classify([
      '/app/node_modules/wrap/index.js:1',
      'module.exports = (fn) => fn(helper);',
      '                            ^',
      '',
      'ReferenceError: helper is not defined',
      '    at module.exports (/app/node_modules/wrap/index.js:1:29)',
      '    at /app/src/main.js:7:11',
      '    at Object.<anonymous> (/app/src/index.js:3:1)',
    ]);

    assert.equal(result.file, '/app/src/main.js');
    assert.equal(result.line, 7);
    assert.equal(result.column, 11);
  });

  it('falls back to the header Node prints when no frame is usable', () => {
    const result = classify([
      '/app/lib/cart.js:5',
      '  return formatPrice(sum);',
      '  ^',
      '',
      'ReferenceError: formatPrice is not defined',
      '    at node:internal/main/run_main_module:36:49',
    ]);

    assert.equal(result.file, '/app/lib/cart.js');
    assert.equal(result.line, 5);
  });

  it('reads a Windows stack, including a path with a space and a node_modules frame', () => {
    const app = ['C:', 'Users', 'Dev', 'My App'].join(BS);
    const result = classify([
      app + BS + 'node_modules' + BS + 'wrap' + BS + 'index.js:1',
      'module.exports = (fn) => fn(helper);',
      '                            ^',
      '',
      'ReferenceError: helper is not defined',
      '    at module.exports (' + app + BS + 'node_modules' + BS + 'wrap' + BS + 'index.js:1:29)',
      '    at Object.<anonymous> (' + app + BS + 'src' + BS + 'main.js:7:11)',
      '    at Module._compile (node:internal/modules/cjs/loader:1781:14)',
    ]);

    assert.equal(result.type, 'runtime_error');
    assert.equal(result.file, app + BS + 'src' + BS + 'main.js');
    assert.equal(result.line, 7);
    assert.equal(result.column, 11);
  });

  it('reads a Windows frame that has no function name', () => {
    const file = ['C:', 'proj', 'viadep.js'].join(BS);
    const result = classify(['ReferenceError: total is not defined', '    at ' + file + ':3:11']);

    assert.equal(result.file, file);
    assert.equal(result.line, 3);
  });

  it('keeps the old TypeError-of-undefined classification and location', () => {
    const result = classify([
      "TypeError: Cannot read properties of undefined (reading 'id')",
      '    at handler (/app/src/routes.js:14:22)',
    ]);

    assert.equal(result.type, 'runtime_error');
    assert.equal(result.file, '/app/src/routes.js');
    assert.equal(result.line, 14);
  });
});

describe('isLikelyUserFile', () => {
  it('rejects internals and node_modules on both path styles', () => {
    assert.equal(isLikelyUserFile('node:internal/modules/cjs/loader'), false);
    assert.equal(isLikelyUserFile('/app/node_modules/x/index.js'), false);
    assert.equal(isLikelyUserFile(['C:', 'app', 'node_modules', 'x', 'index.js'].join(BS)), false);
    assert.equal(isLikelyUserFile('node_modules/x/index.js'), false);
    assert.equal(isLikelyUserFile(['C:', 'app', 'src', 'main.js'].join(BS)), true);
    assert.equal(isLikelyUserFile('/app/src/main.js'), true);
  });
});

describe('workspace-scoped locations', () => {
  function makeTree(): { base: string; ws: string; outside: string } {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-monitor-')));
    const ws = path.join(base, 'ws');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(path.join(ws, 'lib'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(ws, 'lib', 'cart.js'), 'module.exports = {};');
    fs.writeFileSync(path.join(ws, 'app.js'), "require('./lib/cart');");
    fs.writeFileSync(path.join(outside, 'tool.js'), 'module.exports = {};');
    return { base, ws, outside };
  }

  it('reports the first frame inside the workspace, relative to it', () => {
    const { base, ws, outside } = makeTree();
    try {
      const result = classifyError(
        [
          'ReferenceError: formatPrice is not defined',
          '    at run (' + path.join(outside, 'tool.js') + ':3:1)',
          '    at total (' + path.join(ws, 'lib', 'cart.js') + ':5:3)',
          '    at Object.<anonymous> (' + path.join(ws, 'app.js') + ':2:23)',
        ],
        1,
        { workspaceRoot: ws },
      );

      assert.equal(result.type, 'runtime_error');
      assert.equal(result.file, 'lib/cart.js');
      assert.equal(result.line, 5);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('skips a frame that names a directory inside the workspace, for the next real file', () => {
    const { base, ws } = makeTree();
    try {
      // lib/ exists as a directory; only lib/cart.js is a file to patch.
      const result = classifyError(
        [
          'ReferenceError: formatPrice is not defined',
          '    at weird (' + path.join(ws, 'lib') + ':1:1)',
          '    at total (' + path.join(ws, 'lib', 'cart.js') + ':5:3)',
        ],
        1,
        { workspaceRoot: ws },
      );
      assert.equal(result.file, 'lib/cart.js');
      assert.equal(result.line, 5);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('reports no location when every candidate is outside the workspace', () => {
    const { base, ws, outside } = makeTree();
    try {
      const result = classifyError(
        [
          path.join(outside, 'tool.js') + ':3',
          'helper();',
          '^',
          '',
          'ReferenceError: helper is not defined',
          '    at run (' + path.join(outside, 'tool.js') + ':3:1)',
          '    at ../outside/tool.js:3:1',
          'Error at ' + path.join('..', 'outside', 'tool.js') + ':3:1',
        ],
        1,
        { workspaceRoot: ws },
      );

      assert.equal(result.type, 'runtime_error');
      assert.equal(result.file, undefined);
      assert.equal(result.line, undefined);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('skips a path that does not exist and makes a relative one workspace-relative', () => {
    const { base, ws } = makeTree();
    try {
      const result = classifyError(
        [
          'ReferenceError: formatPrice is not defined',
          '    at total (' + path.join(ws, 'lib', 'gone.js') + ':5:3)',
          '    at Object.<anonymous> (./lib/cart.js:9:1)',
        ],
        1,
        { workspaceRoot: ws },
      );

      assert.equal(result.file, 'lib/cart.js');
      assert.equal(result.line, 9);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('leaves a compile error location unchanged apart from being workspace-relative', () => {
    const { base, ws } = makeTree();
    try {
      const result = classifyError(
        ['lib/cart.js(1,1): error TS2304: Cannot find name foo.'],
        1,
        { workspaceRoot: ws },
      );

      assert.equal(result.type, 'build_error');
      assert.equal(result.file, 'lib/cart.js');
      assert.equal(result.line, 1);
      assert.equal(result.column, 1);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
