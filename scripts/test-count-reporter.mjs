// A node:test reporter that writes one JSON object: what the runner reported for
// each test file, and the runner's own totals. run-node-tests.js reads it after
// the run to prove that every file reported in full (see that file for why).
export default async function* countReporter(source) {
  const files = {};
  const totals = {};
  const entry = (file) => {
    const key = file || '';
    if (!files[key]) files[key] = { tests: 0, pass: 0, fail: 0, summary: null };
    return files[key];
  };
  for await (const event of source) {
    const data = event.data || {};
    if (event.type === 'test:pass' || event.type === 'test:fail') {
      // Suites (describe) are not tests in the runner's own count.
      if (data.details && data.details.type === 'suite') continue;
      const e = entry(data.file);
      e.tests += 1;
      if (event.type === 'test:pass') e.pass += 1;
      else e.fail += 1;
    } else if (event.type === 'test:summary') {
      // One per file, written by the file's own process as its last message,
      // then one for the whole run (no file).
      if (data.file) entry(data.file).summary = data.counts || {};
      else totals.summary = data.counts || {};
    } else if (event.type === 'test:diagnostic' && data.nesting === 0 && !data.file) {
      const m = /^(tests|suites|pass|fail|cancelled|skipped|todo) ([0-9]+)$/.exec(String(data.message));
      if (m) totals[m[1]] = Number(m[2]);
    }
  }
  yield JSON.stringify({ files, totals }) + String.fromCharCode(10);
}
