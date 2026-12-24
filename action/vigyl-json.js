#!/usr/bin/env node
'use strict';
/*
 * JSON and Markdown for vigyl-action.sh, so the shell script never builds or
 * parses JSON itself. Plain Node, no dependencies: it runs on the runner as is.
 *
 *   token                         a random marker for ::stop-commands::
 *   body                          {"command": $VIGYL_COMMAND}, the only field the API accepts
 *   field <file> <name>           one field of a response, reduced to safe characters
 *   summary-check <file> <code> <version> <doctor>
 *   summary-analyze <file> <code>
 *   summary-heal <file> <http-status>
 *
 * What the server sends is data: every value that reaches the log, an output
 * or the summary is cut to one line or fenced, and stripped of control bytes.
 */
const fs = require('node:fs');
const crypto = require('node:crypto');

const NL = String.fromCharCode(10);
const ESC = String.fromCharCode(27);
const ANSI = new RegExp(ESC + '[[][0-9;?]*[ -/]*[@-~]', 'g');
const SAFE_ID = new RegExp('^[A-Za-z0-9_-]{1,64}$');
const MAX_TEXT = 60000;

function readJson(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Text with escapes and control bytes removed; newlines and tabs kept when asked. */
function clean(value, keepLines) {
  const text = String(value === undefined || value === null ? '' : value).replace(ANSI, '');
  let out = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (keepLines && (code === 10 || code === 9)) out += char;
    else if (code < 32 || (code >= 127 && code < 160)) out += keepLines ? '' : ' ';
    else out += char;
  }
  return out;
}

function oneLine(value, limit) {
  const text = clean(value, false).replace(new RegExp(' +', 'g'), ' ').trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

/** A table cell: one line, and a pipe cannot end the cell early. */
function cell(value) {
  return oneLine(value, 300).split('|').join('&#124;');
}

/** A fenced block that the text inside cannot close early. */
function fenced(value) {
  let text = clean(value, true);
  if (text.length > MAX_TEXT) text = '…' + text.slice(text.length - MAX_TEXT);
  let longest = 0;
  for (const run of text.match(new RegExp('`+', 'g')) || []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return fence + 'text' + NL + text.replace(new RegExp('[' + NL + ']+$'), '') + NL + fence;
}

function field(file, name) {
  const body = readJson(file);
  if (name === 'success') return body.success === true ? 'true' : 'false';
  if (name === 'problem') return oneLine(body.message || body.error || 'no details', 200);
  const value = body[name];
  return typeof value === 'string' && SAFE_ID.test(value) ? value : '';
}

function summaryCheck(file, code, version, doctor) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    text = '(no output)';
  }
  const passed = code === '0';
  return [
    '## Vigyl doctor',
    '',
    (passed ? 'Passed' : 'Failed (exit ' + oneLine(code, 8) + ')') +
      ' · `@vigylx/cli@' + oneLine(version, 40) + '` · checks: `' + oneLine(doctor, 10) + '`',
    '',
    fenced(text),
    '',
  ].join(NL);
}

function summaryAnalyze(file, code) {
  const lines = ['## Vigyl log analysis', ''];
  if (code !== '0') {
    lines.push('Could not analyse the log (exit ' + oneLine(code, 8) + '). Analysis needs a Vigyl config with a model key on the runner; see docs/GITHUB-ACTION.md.', '');
    return lines.join(NL);
  }
  const result = readJson(file);
  lines.push(oneLine(result.summary || 'No summary.', 1000), '');
  lines.push('| Lines read | Errors | Warnings |', '|---|---|---|');
  lines.push('| ' + cell(result.linesRead) + ' | ' + cell(result.errorCount) + ' | ' + cell(result.warningCount) + ' |', '');
  const anomalies = Array.isArray(result.anomalies) ? result.anomalies.slice(0, 20) : [];
  if (anomalies.length > 0) {
    lines.push('| Severity | Anomaly |', '|---|---|');
    for (const item of anomalies) {
      const entry = item !== null && typeof item === 'object' ? item : {};
      lines.push('| ' + cell(entry.severity) + ' | ' + cell(entry.description || entry.message || entry.title) + ' |');
    }
    lines.push('');
  }
  const suggestions = Array.isArray(result.suggestions) ? result.suggestions.slice(0, 20) : [];
  if (suggestions.length > 0) {
    lines.push('Suggestions (not run):', '');
    for (const item of suggestions) {
      const entry = item !== null && typeof item === 'object' ? item : {};
      lines.push('- ' + cell(entry.fix) + (entry.command ? ' (`' + cell(entry.command).split('`').join("'") + '`)' : ''));
    }
    lines.push('');
  }
  return lines.join(NL);
}

function summaryHeal(file, httpStatus) {
  const body = readJson(file);
  const status = typeof body.status === 'string' && SAFE_ID.test(body.status) ? body.status : 'error';
  const lines = ['## Vigyl request', ''];
  if (status === 'approval_required') {
    lines.push(
      '**Waiting for a person.** This command needs approval. Approve or deny it on your phone or Telegram.',
      'This action cannot approve it, and neither can an API key.',
      '',
    );
  } else if (status === 'running') {
    lines.push('**Still running** on the server.', '');
  }
  lines.push('| | |', '|---|---|');
  lines.push('| HTTP | ' + cell(httpStatus) + ' |');
  lines.push('| Status | ' + cell(status) + ' |');
  if (body.id !== undefined) lines.push('| Command id | ' + cell(body.id) + ' |');
  if (body.request !== undefined) lines.push('| Request | ' + cell(body.request) + ' |');
  if (body.command !== undefined) lines.push('| Ran | `' + cell(body.command).split('`').join("'") + '` |');
  if (body.exitCode !== undefined) lines.push('| Exit code | ' + cell(body.exitCode) + ' |');
  const approval = body.approval !== null && typeof body.approval === 'object' ? body.approval : undefined;
  if (approval !== undefined) {
    lines.push('| Waiting on | `' + cell(approval.command).split('`').join("'") + '` |');
    if (Array.isArray(approval.reasons) && approval.reasons.length > 0) {
      lines.push('| Why | ' + approval.reasons.slice(0, 5).map(cell).join('; ') + ' |');
    }
    if (approval.expiresAt !== undefined) lines.push('| Expires | ' + cell(approval.expiresAt) + ' |');
  }
  if (body.message !== undefined || body.error !== undefined) lines.push('| Message | ' + cell(body.message || body.error) + ' |');
  lines.push('');
  if (typeof body.output === 'string' && body.output !== '') lines.push('Output:', '', fenced(body.output), '');
  else if (body.outputOmitted === true) lines.push('Output omitted: give the key the commands:read scope to see it here.', '');
  return lines.join(NL);
}

function main(argv) {
  const [command, ...args] = argv;
  switch (command) {
    case 'token':
      return crypto.randomBytes(16).toString('hex');
    case 'body':
      return JSON.stringify({ command: String(process.env.VIGYL_COMMAND || '').trim() });
    case 'field':
      return field(args[0], args[1]);
    case 'summary-check':
      return summaryCheck(args[0], args[1], args[2], args[3]);
    case 'summary-analyze':
      return summaryAnalyze(args[0], args[1]);
    case 'summary-heal':
      return summaryHeal(args[0], args[1]);
    default:
      process.stderr.write('vigyl-json: unknown command' + NL);
      process.exit(2);
  }
  return '';
}

if (require.main === module) process.stdout.write(main(process.argv.slice(2)) + NL);

module.exports = { clean, oneLine, cell, fenced, field, summaryCheck, summaryAnalyze, summaryHeal };
