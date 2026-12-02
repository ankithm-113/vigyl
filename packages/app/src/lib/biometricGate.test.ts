import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GATE_MESSAGES, SECURITY_LEVEL, confirmApproval, promptFor, type LocalAuthApi } from './biometricGate';

type AuthAnswer = { success: true } | { success: false; error: string };

function fakeAuth(level: number | Error, answer: AuthAnswer | Error = { success: true }) {
  const calls: Parameters<LocalAuthApi['authenticateAsync']>[0][] = [];
  const auth: LocalAuthApi = {
    async getEnrolledLevelAsync() {
      if (level instanceof Error) throw level;
      return level;
    },
    async authenticateAsync(options) {
      calls.push(options);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { auth, calls };
}

const BIOMETRIC_STRONG = 3;

describe('confirmApproval', () => {
  it('asks for biometrics with the passcode as fallback when biometrics are enrolled', async () => {
    const { auth, calls } = fakeAuth(BIOMETRIC_STRONG);
    assert.deepEqual(await confirmApproval(auth, 'Approve: rm -rf build'), { ok: true, method: 'device' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.promptMessage, 'Approve: rm -rf build');
    assert.equal(calls[0]?.disableDeviceFallback, false, 'the passcode must always be an option');
  });

  it('asks for the passcode on a phone with a passcode but no biometrics', async () => {
    const { auth, calls } = fakeAuth(SECURITY_LEVEL.SECRET);
    assert.deepEqual(await confirmApproval(auth, 'Approve'), { ok: true, method: 'device' });
    assert.equal(calls.length, 1);
  });

  it('blocks approval on a phone with no screen lock, and says how to fix it', async () => {
    const { auth, calls } = fakeAuth(SECURITY_LEVEL.NONE);
    assert.deepEqual(await confirmApproval(auth, 'Approve'), {
      ok: false,
      reason: 'no_lock',
      message: 'Enable a screen lock to approve this action.',
    });
    assert.equal(calls.length, 0, 'nothing to prompt with');
  });

  it('blocks just the same when the prompt reports that nothing is set up', async () => {
    for (const error of ['not_enrolled', 'passcode_not_set', 'not_available']) {
      const { auth } = fakeAuth(SECURITY_LEVEL.SECRET, { success: false, error });
      assert.deepEqual(await confirmApproval(auth, 'Approve'), { ok: false, reason: 'no_lock', message: GATE_MESSAGES.no_lock }, error);
    }
  });

  it('the only way through is the device confirming it', async () => {
    const levels = [SECURITY_LEVEL.NONE, SECURITY_LEVEL.SECRET, BIOMETRIC_STRONG];
    const outcomes = [{ success: false as const, error: 'not_enrolled' }, { success: false as const, error: 'unknown' }, { success: true as const }];
    for (const level of levels) {
      for (const outcome of outcomes) {
        const result = await confirmApproval(fakeAuth(level, outcome).auth, 'Approve');
        if (result.ok) assert.equal(level > SECURITY_LEVEL.NONE && outcome.success, true, JSON.stringify({ level, outcome }));
      }
    }
  });

  it('a cancelled prompt is not an approval, and says how to retry', async () => {
    for (const error of ['user_cancel', 'system_cancel', 'app_cancel', 'user_fallback']) {
      const { auth } = fakeAuth(BIOMETRIC_STRONG, { success: false, error });
      assert.deepEqual(await confirmApproval(auth, 'Approve'), { ok: false, reason: 'cancelled', message: GATE_MESSAGES.cancelled }, error);
    }
  });

  it('a lockout is not an approval, and says to unlock the phone', async () => {
    const { auth } = fakeAuth(BIOMETRIC_STRONG, { success: false, error: 'lockout' });
    assert.deepEqual(await confirmApproval(auth, 'Approve'), { ok: false, reason: 'locked_out', message: GATE_MESSAGES.locked_out });
  });

  it('fails closed on anything else: failed match, unknown codes, and thrown errors', async () => {
    for (const error of ['authentication_failed', 'timeout', 'unknown', 'invalid_context', 'something new']) {
      const { auth } = fakeAuth(BIOMETRIC_STRONG, { success: false, error });
      assert.equal((await confirmApproval(auth, 'Approve')).ok, false, error);
    }
    assert.equal((await confirmApproval(fakeAuth(BIOMETRIC_STRONG, new Error('native crash')).auth, 'Approve')).ok, false);
    assert.equal((await confirmApproval(fakeAuth(new Error('module missing')).auth, 'Approve')).ok, false);
  });
});

describe('promptFor', () => {
  it('names what is being approved, preferring the daemon command', () => {
    assert.equal(promptFor('rm -rf build', 'clean up'), 'Approve: rm -rf build');
    assert.equal(promptFor(undefined, 'clean up'), 'Approve: clean up');
    assert.equal(promptFor('  ', ''), 'Approve: this action');
  });

  it('cuts a long command to a readable length', () => {
    const prompt = promptFor('x'.repeat(200), '');
    assert.ok(prompt.length <= 'Approve: '.length + 60);
    assert.ok(prompt.endsWith('...'));
  });
});
