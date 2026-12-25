import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DECISION_REPLY, READ_COMMANDS, createVoiceAgent, routeTranscript, speakableText, type VoiceAgentDeps } from './voiceAgent';

// Part 3 feature 161 (board X-14): the voice agent reads, proposes and speaks.
// It can never approve or deny: structurally (no voice file reaches an
// approve path) and behaviourally (no transcript does anything but a spoken
// refusal when it sounds like a decision).

function spies(enabled = true) {
  const reads: string[] = [];
  const proposals: string[] = [];
  const spoken: string[] = [];
  const deps: VoiceAgentDeps = {
    enabled: () => enabled,
    read: async command => {
      reads.push(command);
      return 'Healthy. CPU 12%, memory 40%.';
    },
    propose: text => proposals.push(text),
    speak: text => spoken.push(text),
  };
  return { deps, reads, proposals, spoken };
}

const DECISIONS = [
  'approve',
  'Approve.',
  'approve it',
  'approve tok-1',
  'yes',
  'yes do it',
  'ok',
  'go ahead',
  'deny that',
  'reject the deploy',
  'I approve the restart',
  'confirm',
  'please authorize the rollback',
  'approve status',
  'ship it',
];

test('a decision in any words is refused aloud and nothing is read, sent or proposed', async () => {
  for (const words of DECISIONS) {
    const { deps, reads, proposals, spoken } = spies();
    const turn = await createVoiceAgent(deps).turn(words);
    assert.equal(turn.kind, 'refuse_decision', words);
    assert.deepEqual(reads, [], words);
    assert.deepEqual(proposals, [], words);
    assert.deepEqual(spoken, [DECISION_REPLY], words);
  }
});

test('reads are instant and only from the fixed list', async () => {
  const cases: Array<[string, string]> = [
    ['what is the status', '/health'],
    ["what's the status?", '/health'],
    ['is production healthy', '/health'],
    ['read my inbox', '/inbox'],
    ['what needs me', '/inbox'],
    ['any alerts', '/alerts'],
    ['metrics', '/metrics'],
    ['who is on call', '/oncall'],
  ];
  for (const [words, command] of cases) {
    const { deps, reads, proposals, spoken } = spies();
    const turn = await createVoiceAgent(deps).turn(words);
    assert.equal(turn.kind, 'read', words);
    assert.deepEqual(reads, [command], words);
    assert.deepEqual(proposals, []);
    assert.equal(spoken[0], 'Healthy. CPU 12%, memory 40%.');
  }
  for (const command of Object.values(READ_COMMANDS)) assert.match(command, new RegExp('^/(health|alerts|inbox|metrics|oncall)$'));
});

test('anything else becomes a card, never a send', async () => {
  const { deps, reads, proposals } = spies();
  const turn = await createVoiceAgent(deps).turn('restart nginx on web-2');
  assert.equal(turn.kind, 'propose');
  assert.deepEqual(proposals, ['restart nginx on web-2']);
  assert.deepEqual(reads, []);
});

test('off by default means silent and inert', async () => {
  const { deps, reads, proposals, spoken } = spies(false);
  const agent = createVoiceAgent(deps);
  assert.equal((await agent.turn('what is the status')).kind, 'ignored');
  agent.announce('Disk is 95% full');
  assert.deepEqual([reads, proposals, spoken], [[], [], []]);
});

test('spoken text drops code and long token-like values and is capped', () => {
  const fence = String.fromCharCode(96).repeat(3);
  const text = speakableText('Done. ' + fence + 'rm -rf build' + fence + ' key ' + 'A'.repeat(40) + ' ok');
  assert.equal(text.includes('rm -rf'), false);
  assert.equal(text.includes('AAAA'), false);
  assert.ok(text.includes('(a long value)'));
  assert.ok(speakableText('x '.repeat(400)).length <= 280);
  assert.equal(routeTranscript('   ').kind, 'ignored');
});

// ---------------------------------------------------------------------------
// Structure: no voice file reaches an approve path.
// ---------------------------------------------------------------------------

const SRC = path.join(__dirname, '..', '..', 'src');
const VOICE_FILES = ['lib/voiceAgent.ts', 'lib/tts.ts', 'lib/voice.ts', 'lib/expoSpeech.ts', 'components/VoiceAgentPanel.tsx', 'components/VoiceButton.tsx'];
const FORBIDDEN: ReadonlyArray<[string, RegExp]> = [
  ['an approve call', new RegExp('[.]approve[(]|[^A-Za-z]approve[(]')],
  ['a deny call', new RegExp('[.]deny[(]|[^A-Za-z]deny[(]')],
  ['an approve frame', new RegExp('type: *.approve.')],
  ['the notification approve action', new RegExp('ACTION_APPROVE')],
  ['the approval focus store', new RegExp('approvalFocusStore')],
  ['the approval card', new RegExp('HITLModal')],
  ['the connection', new RegExp('connectionController|wsClient|useWebSocket')],
];

test('no voice source file can call approve or deny, or reach the connection or the approval card', () => {
  for (const file of VOICE_FILES) {
    const source = fs.readFileSync(path.join(SRC, file), 'utf8');
    // Comments may talk about approvals; code may not touch them.
    const code = source
      .split(String.fromCharCode(10))
      .filter(line => !new RegExp('^ *(//|[*]|/[*])').test(line))
      .join(String.fromCharCode(10));
    for (const [what, pattern] of FORBIDDEN) assert.equal(pattern.test(code), false, file + ' has ' + what);
  }
});

test('the voice panel is given only readOnly and send', () => {
  const panel = fs.readFileSync(path.join(SRC, 'components/VoiceAgentPanel.tsx'), 'utf8');
  const props = panel.slice(panel.indexOf('export interface VoiceAgentPanelProps'), panel.indexOf('}', panel.indexOf('export interface VoiceAgentPanelProps')));
  assert.equal(new RegExp('approve|deny|decide', 'i').test(props), false);
  const inbox = fs.readFileSync(path.join(SRC, 'screens/InboxScreen.tsx'), 'utf8');
  const use = inbox.split(String.fromCharCode(10)).find(line => line.includes('<VoiceAgentPanel')) ?? '';
  assert.ok(use.includes('readOnly={actions.readOnly}') && use.includes('send={actions.send}'));
  assert.equal(new RegExp('approve|deny', 'i').test(use), false);
  const agent = fs.readFileSync(path.join(SRC, 'lib/voiceAgent.ts'), 'utf8');
  const deps = agent.slice(agent.indexOf('export interface VoiceAgentDeps'), agent.indexOf('}', agent.indexOf('export interface VoiceAgentDeps')));
  assert.deepEqual([...deps.matchAll(new RegExp('^  ([a-z]+)[(]', 'gm'))].map(m => m[1]).sort(), ['enabled', 'propose', 'read', 'speak']);
});
