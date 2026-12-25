/**
 * Agent Skills (agentskills.io) for runbooks (part 3, feature 132).
 *
 *   export: a runbook becomes <out>/<name>/SKILL.md, the spec's folder
 *     format: front matter with name (a-z, 0-9 and single hyphens, at most 64,
 *     the folder's name) and description (at most 1024), then Markdown. The
 *     body lists the steps with their risk and says plainly that they run
 *     through Vigyl, which asks a person before every write or destructive step.
 *
 *   import: a SKILL.md becomes a DRAFT runbook in .vigyl/runbooks with
 *     `reviewed: false`. runbooks.ts never loads or runs such a file; a person
 *     reads it and changes the flag to true by hand. There is no command that
 *     sets it. Each step is tagged at least [write]: only a step that
 *     assessStep proves read-only is [read], whatever the skill claimed.
 *
 * The spec has no "reviewed" field, so the flag lives in Vigyl's runbook file,
 * not in SKILL.md: a skill that says reviewed: true changes nothing.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AuditInput } from './audit-log';
import { stripControl } from './dashboard-shared';
import {
  RUNBOOK_LIMITS,
  assessStep,
  describeAction,
  higherRisk,
  parseAction,
  parseRunbook,
  runbooksDir,
  type RiskContext,
  type Runbook,
  type RunbookRisk,
  type RunbookStep,
} from './runbooks';

const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const BACKTICK = '`';

export const SKILL_FILENAME = 'SKILL.md';
export const MAX_SKILL_NAME_CHARS = 64;
export const MAX_SKILL_DESCRIPTION_CHARS = 1024;
export const MAX_SKILL_FILE_BYTES = 64 * 1024;
const SKILL_NAME_PATTERN = new RegExp('^[a-z0-9]+(-[a-z0-9]+)*$');

export class SkillError extends Error {}

/** The spec's rules for name: 1-64, a-z 0-9 and hyphens, no leading, trailing or double hyphen. */
export function isSkillName(value: string): boolean {
  return value.length >= 1 && value.length <= MAX_SKILL_NAME_CHARS && SKILL_NAME_PATTERN.test(value);
}

/** A runbook id as a skill name (runbook ids allow a trailing or doubled hyphen; skill names do not). */
export function skillNameFor(id: string): string {
  const name = id.toLowerCase().split(new RegExp('[^a-z0-9]+')).filter((w) => w !== '').join('-').slice(0, MAX_SKILL_NAME_CHARS);
  const trimmed = name.endsWith('-') ? name.slice(0, -1) : name;
  if (!isSkillName(trimmed)) throw new SkillError('Cannot make a skill name from "' + id + '".');
  return trimmed;
}

/** A YAML double-quoted scalar. JSON's quoting is a subset YAML reads the same way. */
function yamlString(value: string): string {
  return JSON.stringify(value);
}

function oneLine(value: string, max: number): string {
  const text = stripControl(value).split(NL).join(' ').split(BACKTICK).join("'").trim();
  return text.length <= max ? text : text.slice(0, max - 3) + '...';
}

const RISK_WORDS: Record<RunbookRisk, string> = {
  read: 'only reads; Vigyl runs it without asking',
  write: 'changes something; Vigyl asks a person first',
  destructive: 'cannot be undone; Vigyl asks a person first and a second check reviews it',
};

/** SKILL.md for a runbook. `context` (optional) adds the system's view of each step's risk. */
export function runbookToSkill(runbook: Runbook, context?: RiskContext): { name: string; text: string } {
  const name = skillNameFor(runbook.id);
  const when = runbook.triggers.length === 0 ? '' : ' Use when you see: ' + runbook.triggers.join('; ') + '.';
  let description = runbook.title + '. A Vigyl runbook.' + when + ' It runs only through Vigyl, which asks a person before every write or destructive step.';
  if (description.length > MAX_SKILL_DESCRIPTION_CHARS) description = description.slice(0, MAX_SKILL_DESCRIPTION_CHARS - 3) + '...';
  const risks = runbook.steps.map((step) => {
    const risk = context === undefined ? step.tag : assessStep(step, context).risk;
    return { step, risk };
  });
  const lines = [
    '---',
    'name: ' + name,
    'description: ' + yamlString(description),
    'compatibility: ' + yamlString('Needs a running Vigyl daemon. The steps are not meant to be run directly.'),
    'metadata:',
    '  vigyl-runbook-id: ' + yamlString(runbook.id),
    '  vigyl-format: "runbook-v1"',
    '---',
    '# ' + oneLine(runbook.title, 200),
    '',
    'This skill describes the Vigyl runbook `' + runbook.id + '`. Run it through Vigyl, never step by step yourself:',
    '',
    '- from a terminal: `vigyl runbook run ' + runbook.id + '` (add `--dry-run` to see each step\'s risk first)',
    '- from chat: `/runbook run ' + runbook.id + '`',
    '',
    'Vigyl runs [read] steps itself. Every [write] or [destructive] step waits for a person\'s approval, and a step',
    'Vigyl judges riskier than its tag is treated as the riskier one. An agent using this skill cannot approve anything.',
    '',
    '## Steps',
    '',
    ...risks.map(({ step, risk }) => step.n + '. [' + risk + '] ' + oneLine(step.text, 300) + ': ' + BACKTICK + describeAction(step.action) + BACKTICK),
    '',
    '## Risks',
    '',
    ...(risks.some((r) => r.risk !== 'read')
      ? risks.filter((r) => r.risk !== 'read').map(({ step, risk }) => '- Step ' + step.n + ' is ' + risk + ': it ' + RISK_WORDS[risk] + '.')
      : ['- Every step only reads.']),
    ...(runbook.triggers.length === 0 ? [] : ['', '## When to use it', '', ...runbook.triggers.map((t) => '- ' + oneLine(t, 200))]),
    '',
  ];
  return { name, text: lines.join(NL) };
}

/** Write <outDir>/<name>/SKILL.md. Never overwrites: an existing folder is refused. */
export function exportSkill(runbook: Runbook, outDir: string, context?: RiskContext): string {
  const skill = runbookToSkill(runbook, context);
  const dir = path.join(path.resolve(outDir), skill.name);
  if (fs.existsSync(dir)) throw new SkillError(dir + ' already exists; remove it or choose another --out.');
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const file = path.join(dir, SKILL_FILENAME);
  fs.writeFileSync(file, skill.text, { mode: 0o644, flag: 'wx' });
  return file;
}

export interface ParsedSkill {
  name: string;
  description: string;
  metadata: Record<string, string>;
  body: string;
}

function unquote(raw: string): string {
  const text = raw.trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value === 'string') return value;
    } catch {
      // Not JSON quoting: fall through to the plain value.
    }
    return text.slice(1, -1);
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) return text.slice(1, -1).split("''").join("'");
  return text;
}

/**
 * The front matter keys the spec defines, read from the simple YAML a skill
 * uses: `key: value` lines and metadata's indented `key: value` pairs.
 * Unknown keys are ignored; nothing in the front matter is ever obeyed.
 */
export function parseSkillMd(text: string, dirName?: string): ParsedSkill {
  const lines = text.split(NL).map((line) => (line.endsWith(CR) ? line.slice(0, -1) : line));
  if ((lines[0] ?? '').trim() !== '---') throw new SkillError('SKILL.md must start with YAML front matter (a line with only ---).');
  const close = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  if (close === -1) throw new SkillError('The front matter is never closed with ---.');
  const fields: Record<string, string> = {};
  const metadata: Record<string, string> = {};
  let inMetadata = false;
  for (const line of lines.slice(1, close)) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    const indented = line.startsWith(' ') || line.startsWith(String.fromCharCode(9));
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1);
    if (indented && inMetadata) {
      metadata[key] = unquote(value);
      continue;
    }
    inMetadata = key === 'metadata' && value.trim() === '';
    if (!inMetadata) fields[key] = unquote(value);
  }
  const name = fields['name'] ?? '';
  const description = fields['description'] ?? '';
  if (!isSkillName(name)) throw new SkillError('name must be 1 to 64 of a-z, 0-9 and single hyphens, not starting or ending with one.');
  if (dirName !== undefined && dirName !== name) throw new SkillError('name "' + name + '" must match its folder "' + dirName + '".');
  if (description.trim() === '' || description.length > MAX_SKILL_DESCRIPTION_CHARS) throw new SkillError('description must be 1 to 1024 characters.');
  return { name, description, metadata, body: lines.slice(close + 1).join(NL) };
}

const STEP_LINE = new RegExp('^[ ]*([0-9]+)[.)][ ]+(.*)$');

/** Numbered lines with one backticked action: the steps a draft can have. Everything else is left out. */
export function stepsFromSkill(body: string): Array<{ text: string; action: string }> {
  const steps: Array<{ text: string; action: string }> = [];
  let inFence = false;
  for (const line of body.split(NL)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = STEP_LINE.exec(line);
    if (match === null) continue;
    let rest = (match[2] ?? '').trim();
    // Whatever tag the skill wrote is dropped: the draft's tag is Vigyl's.
    if (rest.startsWith('[')) {
      const end = rest.indexOf(']');
      if (end !== -1) rest = rest.slice(end + 1).trim();
    }
    const parts = rest.split(BACKTICK);
    if (parts.length !== 3) continue;
    const action = (parts[1] ?? '').trim();
    if (action === '' || action.length > RUNBOOK_LIMITS.actionChars) continue;
    let text = (parts[0] ?? '').trim();
    while (text.endsWith(':')) text = text.slice(0, -1).trim();
    steps.push({ text: text === '' ? action : text, action });
  }
  return steps;
}

/** The draft's tag: [read] only when assessStep proves it, otherwise at least [write]. */
export function draftTag(action: string, context: RiskContext): RunbookRisk {
  const parsed = parseAction(action);
  if ('error' in parsed) return 'write';
  const probe: RunbookStep = { n: 1, line: 1, tag: 'read', text: action, action: parsed };
  const assessment = assessStep(probe, context);
  if (assessment.system === 'read' && assessment.blocked === undefined && assessment.unavailable === undefined) return 'read';
  return higherRisk('write', assessment.system);
}

/** The draft runbook's text, always `reviewed: false`. */
export function skillToDraftRunbook(skill: ParsedSkill, context: RiskContext, now: Date = new Date()): { id: string; text: string; steps: number } {
  const id = skill.name.slice(0, 48).replace(new RegExp('-+$'), '');
  const steps = stepsFromSkill(skill.body).slice(0, RUNBOOK_LIMITS.steps);
  if (steps.length === 0) throw new SkillError('The skill has no steps Vigyl can use: numbered lines with one command or MCP call in backticks.');
  const title = oneLine(skill.description.split('. ')[0] ?? skill.name, 200) || skill.name;
  const lines = [
    '---',
    'id: ' + id,
    'title: ' + yamlString(title),
    'reviewed: false',
    'imported_from: ' + yamlString('skill ' + skill.name),
    '---',
    '# ' + title,
    '',
    'Imported from the Agent Skill "' + skill.name + '" on ' + now.toISOString().slice(0, 10) + '. UNREVIEWED: Vigyl will not run',
    'this until you have read every step and changed "reviewed: false" to "reviewed: true" above, by hand.',
    'Every step is tagged at least [write] unless Vigyl could prove it only reads. Raise any tag you disagree with.',
    '',
    'Skill description: ' + oneLine(skill.description, MAX_SKILL_DESCRIPTION_CHARS),
    '',
    ...steps.map((step, i) => (i + 1) + '. [' + draftTag(step.action, context) + '] ' + oneLine(step.text, 300) + ': ' + BACKTICK + step.action + BACKTICK),
    '',
  ];
  const text = lines.join(NL);
  const check = parseRunbook(text);
  if (!check.ok) throw new SkillError('The draft did not parse: ' + check.errors.map((e) => 'line ' + e.line + ': ' + e.message).join('; '));
  if (check.runbook.reviewed !== false) throw new SkillError('internal: a draft must be unreviewed');
  return { id, text, steps: steps.length };
}

export interface ImportOptions {
  workspaceRoot: string;
  context: RiskContext;
  audit?: (input: AuditInput) => void;
  actor?: string;
  now?: Date;
}

/** Read <dir>/SKILL.md and write the draft. Never overwrites a runbook. */
export function importSkill(dir: string, options: ImportOptions): { id: string; file: string; steps: number } {
  const skillFile = path.join(path.resolve(dir), SKILL_FILENAME);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(skillFile);
  } catch {
    throw new SkillError('No ' + SKILL_FILENAME + ' in ' + dir + '.');
  }
  if (!stat.isFile()) throw new SkillError(skillFile + ' is not a regular file.');
  if (stat.size > MAX_SKILL_FILE_BYTES) throw new SkillError(skillFile + ' is larger than ' + MAX_SKILL_FILE_BYTES + ' bytes.');
  const skill = parseSkillMd(fs.readFileSync(skillFile, 'utf8'), path.basename(path.resolve(dir)));
  const draft = skillToDraftRunbook(skill, options.context, options.now);
  const target = runbooksDir(options.workspaceRoot);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const file = path.join(target, draft.id + '.md');
  try {
    fs.writeFileSync(file, draft.text, { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new SkillError(file + ' already exists; Vigyl never overwrites a runbook.');
    throw err;
  }
  try {
    options.audit?.({
      type: 'skill_import',
      actor: options.actor ?? 'cli',
      target: draft.id,
      outcome: 'success',
      detail: { skill: skill.name, steps: draft.steps, reviewed: false },
    });
  } catch {
    // The audit log never decides an import.
  }
  return { id: draft.id, file, steps: draft.steps };
}
