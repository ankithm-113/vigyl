import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HOLD_MS, MAX_TRANSCRIPT_LENGTH, VOICE_MESSAGES, cleanTranscript, createVoiceInput, recognitionOptions, stopsOnRelease,
  type SpeechApi, type SpeechPermission, type VoiceRecognitionOptions, type VoiceSnapshot,
} from './voice';

type Listener = (event?: unknown) => void;

function fakeSpeech(options: {
  available?: boolean;
  onDevice?: boolean;
  permission?: SpeechPermission;
  response?: SpeechPermission;
} = {}) {
  const listeners = new Map<string, Set<Listener>>();
  const calls: string[] = [];
  const started: VoiceRecognitionOptions[] = [];
  const api: SpeechApi = {
    isRecognitionAvailable: () => options.available ?? true,
    supportsOnDeviceRecognition: () => options.onDevice ?? true,
    getPermissionsAsync: async () => { calls.push('get'); return options.permission ?? { granted: true, canAskAgain: true }; },
    requestPermissionsAsync: async () => { calls.push('request'); return options.response ?? { granted: true, canAskAgain: true }; },
    start: (o) => { calls.push('start'); started.push(o); },
    stop: () => { calls.push('stop'); },
    abort: () => { calls.push('abort'); },
    addListener: ((event: string, listener: Listener) => {
      const set = listeners.get(event) ?? new Set<Listener>();
      set.add(listener);
      listeners.set(event, set);
      return { remove: () => set.delete(listener) };
    }) as SpeechApi['addListener'],
  };
  const emit = (event: string, payload?: unknown) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
  };
  const count = () => [...listeners.values()].reduce((n, set) => n + set.size, 0);
  return { api, calls, started, emit, count };
}

function harness(api: SpeechApi | null) {
  const transcripts: [string, boolean][] = [];
  const states: VoiceSnapshot[] = [];
  const input = createVoiceInput(api, {
    onTranscript: (text, isFinal) => transcripts.push([text, isFinal]),
    onChange: (snapshot) => states.push(snapshot),
  });
  return { input, transcripts, states };
}

const result = (transcript: string, isFinal = true) => ({ isFinal, results: [{ transcript }] });

test('recognition is on-device only and never keeps audio', () => {
  const options = recognitionOptions();
  assert.equal(options.requiresOnDeviceRecognition, true);
  assert.deepEqual(options.androidIntentOptions, { EXTRA_PREFER_OFFLINE: true });
  assert.deepEqual(options.recordingOptions, { persist: false });
  assert.equal(options.continuous, false);
  assert.equal('audioSource' in options, false);
  assert.equal(recognitionOptions('de-DE').lang, 'de-DE');
});

test('a phone without on-device recognition gets "unavailable" and nothing starts', async () => {
  for (const fake of [fakeSpeech({ onDevice: false }), fakeSpeech({ available: false })]) {
    const h = harness(fake.api);
    await h.input.press();
    assert.equal(h.input.snapshot().status, 'unavailable');
    assert.equal(h.input.snapshot().message, VOICE_MESSAGES.unavailable);
    assert.deepEqual(fake.calls, []);
  }
  const missing = harness(null);
  await missing.input.press();
  assert.equal(missing.input.snapshot().status, 'unavailable');
});

test('first use: the rationale is shown before Android is asked; declining asks nothing', async () => {
  const fake = fakeSpeech({ permission: { granted: false, canAskAgain: true } });
  const h = harness(fake.api);
  await h.input.press();
  assert.equal(h.input.snapshot().status, 'needs_rationale');
  assert.deepEqual(fake.calls, ['get']);
  h.input.dismissRationale();
  assert.equal(h.input.snapshot().status, 'idle');
  assert.deepEqual(fake.calls, ['get']);
});

test('agreeing to the rationale requests the permission, then listens', async () => {
  const fake = fakeSpeech({ permission: { granted: false, canAskAgain: true } });
  const h = harness(fake.api);
  await h.input.press();
  await h.input.grantAndStart();
  assert.deepEqual(fake.calls, ['get', 'request', 'start']);
  assert.equal(h.input.snapshot().status, 'listening');
});

test('a refused or blocked permission says how to turn it on and never starts', async () => {
  const refused = fakeSpeech({ permission: { granted: false, canAskAgain: true }, response: { granted: false, canAskAgain: false } });
  const h = harness(refused.api);
  await h.input.press();
  await h.input.grantAndStart();
  assert.equal(h.input.snapshot().status, 'blocked');
  assert.equal(refused.calls.includes('start'), false);

  const blocked = fakeSpeech({ permission: { granted: false, canAskAgain: false } });
  const b = harness(blocked.api);
  await b.input.press();
  assert.equal(b.input.snapshot().status, 'blocked');
  assert.equal(b.input.snapshot().message, VOICE_MESSAGES.blocked);
  assert.deepEqual(blocked.calls, ['get']);
});

test('what is heard only reaches onTranscript, cleaned; the end returns to idle and drops listeners', async () => {
  const fake = fakeSpeech();
  const h = harness(fake.api);
  await h.input.press();
  assert.equal(h.input.snapshot().status, 'listening');
  fake.emit('result', result('restart', false));
  fake.emit('result', result('restart the' + String.fromCharCode(10) + 'web   server'));
  assert.deepEqual(h.transcripts, [['restart', false], ['restart the web server', true]]);
  fake.emit('end');
  assert.equal(h.input.snapshot().status, 'idle');
  assert.equal(fake.count(), 0);
  // A late event from the finished session changes nothing.
  fake.emit('result', result('rm -rf /'));
  assert.equal(h.transcripts.length, 2);
});

test('pressing again while listening stops it; stop keeps the final result', async () => {
  const fake = fakeSpeech();
  const h = harness(fake.api);
  await h.input.press();
  await h.input.press();
  assert.deepEqual(fake.calls, ['get', 'start', 'stop']);
  fake.emit('result', result('show disk usage'));
  assert.deepEqual(h.transcripts, [['show disk usage', true]]);
});

test('cancel aborts, ignores anything after it and needs no permission again', async () => {
  const fake = fakeSpeech();
  const h = harness(fake.api);
  await h.input.press();
  h.input.cancel();
  assert.deepEqual(fake.calls, ['get', 'start', 'abort']);
  assert.equal(h.input.snapshot().status, 'idle');
  fake.emit('result', result('deploy'));
  assert.deepEqual(h.transcripts, []);
  assert.equal(fake.count(), 0);
});

test('recognizer errors map to plain messages', async () => {
  const cases: [string, VoiceSnapshot][] = [
    ['no-speech', { status: 'idle', message: VOICE_MESSAGES.noSpeech }],
    ['not-allowed', { status: 'blocked', message: VOICE_MESSAGES.blocked }],
    ['language-not-supported', { status: 'idle', message: VOICE_MESSAGES.language }],
    ['network', { status: 'unavailable', message: VOICE_MESSAGES.unavailable }],
    ['aborted', { status: 'idle', message: null }],
    ['something-new', { status: 'idle', message: VOICE_MESSAGES.failed }],
  ];
  for (const [code, expected] of cases) {
    const fake = fakeSpeech();
    const h = harness(fake.api);
    await h.input.press();
    fake.emit('error', { error: code, message: 'native text' });
    assert.deepEqual(h.input.snapshot(), expected, code);
  }
});

test('a start that throws ends idle with a message, not stuck listening', async () => {
  const fake = fakeSpeech();
  fake.api.start = () => { throw new Error('busy'); };
  const h = harness(fake.api);
  await h.input.press();
  assert.equal(h.input.snapshot().status, 'idle');
  assert.equal(h.input.snapshot().message, VOICE_MESSAGES.failed);
  assert.equal(fake.count(), 0);
});

test('cleanTranscript: control characters become spaces, one line, bounded, non-strings empty', () => {
  assert.equal(cleanTranscript('  a' + String.fromCharCode(0) + 'b' + String.fromCharCode(27) + '[31m c  '), 'a b [31m c');
  assert.equal(cleanTranscript('x'.repeat(MAX_TRANSCRIPT_LENGTH + 50)).length, MAX_TRANSCRIPT_LENGTH);
  assert.equal(cleanTranscript(undefined), '');
  assert.equal(cleanTranscript(42), '');
});

test('hold-to-talk: a hold stops on release, a tap keeps listening', () => {
  assert.equal(stopsOnRelease(HOLD_MS), true);
  assert.equal(stopsOnRelease(HOLD_MS - 1), false);
  assert.equal(stopsOnRelease(Number.NaN), false);
});

test('the voice input has no way to send or approve', () => {
  const h = harness(fakeSpeech().api);
  assert.deepEqual(Object.keys(h.input).sort(), ['cancel', 'dismissRationale', 'grantAndStart', 'press', 'snapshot', 'stop']);
});
