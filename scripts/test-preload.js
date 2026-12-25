'use strict';
// Loaded with -r into the node --test runner and, through execArgv, into every
// test-file child it spawns. Each child sends its results to the runner over a
// pipe, and on macOS (and whenever the reader falls behind) a pipe write is
// asynchronous: --test-force-exit then calls process.exit() with the last
// writes still queued, and the runner silently loses the end of that file
// (2026-12-25: the daemon reported 3102, 3110 and 3116 tests on three piped
// runs, always the last describe blocks of monitor.test and security.test).
// A blocking handle makes every write finish before exit can run.
for (const stream of [process.stdout, process.stderr]) {
  const handle = stream && stream._handle;
  if (handle && typeof handle.setBlocking === 'function') handle.setBlocking(true);
}
