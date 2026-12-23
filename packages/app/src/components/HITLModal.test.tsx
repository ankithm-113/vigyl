import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { HITLModal, formatRemaining } from './HITLModal';
import { GATE_MESSAGES, promptFor, type GateResult } from '../lib/biometricGate';
import type { ApprovalMetadata } from '../stores/commandStore';

const T0 = 1_764_566_400_000;

function approval(overrides: Partial<Omit<ApprovalMetadata, 'onCall' | 'requestedBy'>> = {}): ApprovalMetadata {
  return {
    approvalId: 'appr-7f3c',
    message: 'Clean the build folder.',
    reasons: ['matches rule: rm -rf', 'outside the project directory'],
    expiresAt: T0 + 5 * 60_000,
    command: 'rm -rf build',
    ...overrides,
  };
}

const OK: GateResult = { ok: true, method: 'device' };

function fakeConfirm() {
  return jest.fn<Promise<GateResult>, [string]>().mockResolvedValue(OK);
}

function deferredConfirmation() {
  let resolve!: (result: GateResult) => void;
  const promise = new Promise<GateResult>(done => { resolve = done; });
  return { promise, resolve };
}

async function setup(props: { approval?: ApprovalMetadata; clock?: { t: number }; request?: string; confirm?: ReturnType<typeof fakeConfirm> } = {}) {
  const clock = props.clock ?? { t: T0 };
  const onApprove = jest.fn();
  const onDeny = jest.fn();
  const confirm = props.confirm ?? fakeConfirm();
  const now = () => clock.t;
  const view = await render(
    <HITLModal
      approval={props.approval ?? approval()}
      request={props.request ?? 'clean up the build folder'}
      onApprove={onApprove}
      onDeny={onDeny}
      now={now}
      confirm={confirm}
    />,
  );
  return { onApprove, onDeny, clock, now, view, confirm };
}

afterEach(() => {
  jest.useRealTimers();
});

describe('HITLModal', () => {
  it('shows what will run, the message, every reason, and what the user asked', async () => {
    await setup();
    expect(screen.getByText('APPROVAL REQUIRED')).toBeTruthy();
    expect(screen.queryByText(/You are on call/)).toBeNull();
    expect(screen.getByText('WILL RUN')).toBeTruthy();
    expect(screen.getByLabelText('Will run: rm -rf build')).toBeTruthy();
    // The visible text, not only the label: what is on screen is what the user reads.
    expect(screen.getByText('rm -rf build')).toBeTruthy();
    expect(screen.queryByText('clean up the build folder')).toBeNull();
    expect(screen.getByText('Clean the build folder.')).toBeTruthy();
    expect(screen.getByText('· matches rule: rm -rf')).toBeTruthy();
    expect(screen.getByText('· outside the project directory')).toBeTruthy();
    expect(screen.getByLabelText('You asked: clean up the build folder')).toBeTruthy();
  });

  it('identifies the requester of a forwarded approval without calling it your request', async () => {
    await setup({ approval: { ...approval(), onCall: true, requestedBy: 'Kai' } });
    expect(screen.getByText('You are on call. Requested by Kai.')).toBeTruthy();
    expect(screen.getByText('rm -rf build')).toBeTruthy();
    expect(screen.queryByLabelText(/^You asked/)).toBeNull();
  });

  it('shows a tool call with its arguments as what will run', async () => {
    await setup({ approval: approval({ command: 'trigger_workflow {"workflow":"deploy.yml","ref":"main"}' }) });
    expect(screen.getByLabelText('Will run: trigger_workflow {"workflow":"deploy.yml","ref":"main"}')).toBeTruthy();
  });

  it('says plainly when the server did not send the command', async () => {
    await setup({ approval: approval({ command: undefined }) });
    expect(screen.getByText(/did not say exactly what will run/)).toBeTruthy();
    expect(screen.queryByLabelText(/^Will run: /)).toBeNull();
  });

  it('approves with the daemon approvalId, exactly once', async () => {
    const { onApprove, onDeny } = await setup();
    await fireEvent.press(screen.getByLabelText('Approve'));
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));
    await fireEvent.press(screen.getByLabelText('Approve'));
    await fireEvent.press(screen.getByLabelText('Deny'));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith('appr-7f3c');
    expect(onDeny).not.toHaveBeenCalled();
  });

  it('confirms once even when two Approve taps are handled before a re-render', async () => {
    // Found in review: the lock was React state only, which is not updated
    // until the next render. Both presses run inside one act(), so React has
    // no chance to re-render and disable the buttons between them.
    const pending = deferredConfirmation();
    const confirm = fakeConfirm().mockReturnValueOnce(pending.promise);
    const { onApprove, onDeny } = await setup({ confirm });
    const approve = screen.getByLabelText('Approve');
    await act(async () => {
      await fireEvent.press(approve);
      await fireEvent.press(approve);
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(onApprove).not.toHaveBeenCalled();
    await act(async () => { pending.resolve(OK); });
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));
    expect(onDeny).not.toHaveBeenCalled();
  });

  it('denies with the daemon approvalId, exactly once', async () => {
    const { onApprove, onDeny, confirm } = await setup();
    await fireEvent.press(screen.getByLabelText('Deny'));
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onDeny).toHaveBeenCalledTimes(1);
    expect(onDeny).toHaveBeenCalledWith('appr-7f3c');
    expect(onApprove).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('counts down to the expiry', async () => {
    jest.useFakeTimers();
    const clock = { t: T0 };
    await setup({ clock });
    expect(screen.getByText('Expires in 5:00')).toBeTruthy();
    clock.t += 61_000;
    await act(async () => {
      jest.advanceTimersByTime(1_000);
    });
    expect(screen.getByText('Expires in 3:59')).toBeTruthy();
  });

  it('refuses to approve once expired, live, but still allows deny', async () => {
    jest.useFakeTimers();
    const clock = { t: T0 + 5 * 60_000 - 1_500 };
    const { onApprove, onDeny, confirm } = await setup({ clock });
    expect(screen.getByText('Expires in 0:02')).toBeTruthy();
    clock.t += 2_000;
    await act(async () => {
      jest.advanceTimersByTime(1_000);
    });
    expect(screen.getByText('This approval has expired.')).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onApprove).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Approve').props.accessibilityState).toMatchObject({ disabled: true });
    await fireEvent.press(screen.getByLabelText('Deny'));
    expect(onDeny).toHaveBeenCalledWith('appr-7f3c');
  });

  it('checks the deadline at the moment of the tap, before the countdown notices', async () => {
    // Found in review: the handler trusted the once-a-second display state,
    // so a tap in the gap after expiry still approved.
    const clock = { t: T0 + 5 * 60_000 - 500 };
    const { onApprove, confirm } = await setup({ clock });
    expect(screen.getByLabelText('Approve').props.accessibilityState).toMatchObject({ disabled: false });
    clock.t += 1_000; // now past expiry, and no timer has fired
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onApprove).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByText('This approval has expired.')).toBeTruthy();
  });

  it('shows an approval that arrived already expired as expired', async () => {
    const { onApprove, confirm } = await setup({ approval: approval({ expiresAt: T0 - 1 }) });
    expect(screen.getByText('This approval has expired.')).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onApprove).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('allows approval when the daemon gave no expiry, and shows no countdown', async () => {
    const { onApprove } = await setup({ approval: approval({ expiresAt: undefined }) });
    expect(screen.queryByText(/Expires in/)).toBeNull();
    await fireEvent.press(screen.getByLabelText('Approve'));
    await waitFor(() => expect(onApprove).toHaveBeenCalledWith('appr-7f3c'));
  });

  it('leaves out the reasons block when there are none', async () => {
    await setup({ approval: approval({ reasons: [] }) });
    expect(screen.queryByText(/^· /)).toBeNull();
  });

  it('treats a new approvalId as a new decision', async () => {
    const { onApprove, onDeny, now, view, confirm } = await setup();
    await fireEvent.press(screen.getByLabelText('Approve'));
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));
    await view.rerender(
      <HITLModal approval={approval({ approvalId: 'appr-next' })} request="tidy" onApprove={onApprove} onDeny={onDeny} now={now} confirm={confirm} />,
    );
    await fireEvent.press(screen.getByLabelText('Approve'));
    await waitFor(() => expect(onApprove.mock.calls).toEqual([['appr-7f3c'], ['appr-next']]));
  });

  it('does not reset a decision when only the clock function changes', async () => {
    const { onApprove, onDeny, view, confirm } = await setup();
    await fireEvent.press(screen.getByLabelText('Approve'));
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));
    await view.rerender(
      <HITLModal approval={approval()} request="clean up the build folder" onApprove={onApprove} onDeny={onDeny} now={() => T0 + 1} confirm={confirm} />,
    );
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  it('cannot be dismissed without a decision (Android back)', async () => {
    const { onApprove, onDeny } = await setup();
    // The host tree does not keep onRequestClose, so walk up React's
    // component tree from the modal's own text to the Modal element.
    let fiber = screen.getByText('APPROVAL REQUIRED').unstable_fiber as { return: unknown; memoizedProps?: { onRequestClose?: () => void } } | null;
    while (fiber && typeof fiber.memoizedProps?.onRequestClose !== 'function') {
      fiber = fiber.return as typeof fiber;
    }
    const onRequestClose = fiber?.memoizedProps?.onRequestClose;
    expect(typeof onRequestClose).toBe('function');
    await act(async () => {
      onRequestClose?.();
    });
    expect(screen.getByText('APPROVAL REQUIRED')).toBeTruthy();
    expect(onApprove).not.toHaveBeenCalled();
    expect(onDeny).not.toHaveBeenCalled();
  });

  it('does not promise Face ID', async () => {
    await setup();
    expect(screen.queryByText(/Face ID/i)).toBeNull();
  });
});

describe('formatRemaining', () => {
  it('formats minutes and zero-padded seconds, rounding up', () => {
    expect(formatRemaining(245_000)).toBe('4:05');
    expect(formatRemaining(1)).toBe('0:01');
    expect(formatRemaining(0)).toBe('0:00');
    expect(formatRemaining(-5_000)).toBe('0:00');
    expect(formatRemaining(60_000)).toBe('1:00');
  });
});

describe('refused decisions', () => {
  it('a refused decision unlocks the buttons so the user can try again', async () => {
    // Carried from the Day 7 review: the buttons locked before anyone knew
    // whether the decision was accepted.
    const onApprove = jest.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const onDeny = jest.fn();
    await render(<HITLModal approval={approval()} request="clean up" onApprove={onApprove} onDeny={onDeny} now={() => T0} confirm={fakeConfirm()} />);
    await fireEvent.press(screen.getByLabelText('Approve'));
    await waitFor(() => expect(screen.getByLabelText('Approve').props.accessibilityState).toMatchObject({ disabled: false }));
    await fireEvent.press(screen.getByLabelText('Approve'));
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText('Approve').props.accessibilityState).toMatchObject({ disabled: true });
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onApprove).toHaveBeenCalledTimes(2);
  });
});

describe('confirmation gate', () => {
  it('shows confirmation in progress and approves only after confirmation succeeds', async () => {
    const pending = deferredConfirmation();
    const confirm = fakeConfirm().mockReturnValueOnce(pending.promise);
    const { onApprove } = await setup({ confirm });
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(promptFor(approval().command, 'clean up the build folder'));
    expect(screen.getByText('CONFIRMING...')).toBeTruthy();
    expect(screen.getByLabelText('Approve').props.accessibilityState).toMatchObject({ disabled: true });
    expect(screen.getByLabelText('Deny').props.accessibilityState).toMatchObject({ disabled: false });
    expect(onApprove).not.toHaveBeenCalled();
    await act(async () => { pending.resolve(OK); });
    await waitFor(() => expect(onApprove).toHaveBeenCalledWith('appr-7f3c'));
    expect(screen.queryByText('CONFIRMING...')).toBeNull();
  });

  it.each(['cancelled', 'failed'] as const)('unlocks on %s confirmation and allows a retry', async reason => {
    const pending = deferredConfirmation();
    const confirm = fakeConfirm().mockReturnValueOnce(pending.promise);
    const { onApprove } = await setup({ confirm });
    await fireEvent.press(screen.getByLabelText('Approve'));
    await act(async () => { pending.resolve({ ok: false, reason, message: GATE_MESSAGES[reason] }); });
    expect(screen.getByText(GATE_MESSAGES[reason]).props.accessibilityLiveRegion).toBe('polite');
    expect(screen.getByLabelText('Approve').props.accessibilityState).toMatchObject({ disabled: false });
    expect(onApprove).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByLabelText('Approve'));
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(GATE_MESSAGES[reason])).toBeNull();
  });

  it('a phone with no screen lock cannot approve: it says how to fix it, and Deny still works', async () => {
    const confirm = fakeConfirm().mockResolvedValue({ ok: false, reason: 'no_lock', message: GATE_MESSAGES.no_lock });
    const { onApprove, onDeny } = await setup({ confirm });
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(await screen.findByText('Enable a screen lock to approve this action.')).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('Approve'));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(onApprove).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByLabelText('Deny'));
    expect(onDeny).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('refuses an approval which expires during confirmation, but still allows Deny', async () => {
    const pending = deferredConfirmation();
    const confirm = fakeConfirm().mockReturnValueOnce(pending.promise);
    const { onApprove, onDeny, clock } = await setup({ confirm });
    await fireEvent.press(screen.getByLabelText('Approve'));
    clock.t = T0 + 5 * 60_000;
    await act(async () => { pending.resolve(OK); });
    expect(onApprove).not.toHaveBeenCalled();
    expect(screen.getByText('This approval expired while you were confirming.')).toBeTruthy();
    expect(screen.getByLabelText('Approve').props.accessibilityState).toMatchObject({ disabled: true });
    await fireEvent.press(screen.getByLabelText('Deny'));
    expect(onDeny).toHaveBeenCalledWith('appr-7f3c');
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('denies immediately while confirmation is pending and ignores its result', async () => {
    const pending = deferredConfirmation();
    const confirm = fakeConfirm().mockReturnValueOnce(pending.promise);
    const { onApprove, onDeny } = await setup({ confirm });
    await fireEvent.press(screen.getByLabelText('Approve'));
    await fireEvent.press(screen.getByLabelText('Deny'));
    expect(onDeny).toHaveBeenCalledWith('appr-7f3c');
    expect(confirm).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve(OK); });
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('ignores a confirmation after unmount', async () => {
    const pending = deferredConfirmation();
    const { onApprove, view } = await setup({ confirm: fakeConfirm().mockReturnValueOnce(pending.promise) });
    await fireEvent.press(screen.getByLabelText('Approve'));
    await view.unmount();
    await act(async () => { pending.resolve(OK); });
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('ignores a pending confirmation when a different approval arrives', async () => {
    const pending = deferredConfirmation();
    const confirm = fakeConfirm().mockReturnValueOnce(pending.promise);
    const { onApprove, onDeny, now, view } = await setup({ confirm });
    await fireEvent.press(screen.getByLabelText('Approve'));
    await view.rerender(
      <HITLModal approval={approval({ approvalId: 'appr-next' })} request="tidy" onApprove={onApprove} onDeny={onDeny} now={now} confirm={confirm} />,
    );
    await act(async () => { pending.resolve(OK); });
    expect(onApprove).not.toHaveBeenCalled();
    expect(screen.queryByText('CONFIRMING...')).toBeNull();
    await fireEvent.press(screen.getByLabelText('Approve'));
    await waitFor(() => expect(onApprove).toHaveBeenCalledWith('appr-next'));
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  it('clears a gate message when a different approval arrives', async () => {
    const confirm = fakeConfirm().mockResolvedValueOnce({ ok: false, reason: 'cancelled', message: GATE_MESSAGES.cancelled });
    const { onApprove, onDeny, now, view } = await setup({ confirm });
    await fireEvent.press(screen.getByLabelText('Approve'));
    await screen.findByText(GATE_MESSAGES.cancelled);
    await view.rerender(
      <HITLModal approval={approval({ approvalId: 'appr-next' })} request="tidy" onApprove={onApprove} onDeny={onDeny} now={now} confirm={confirm} />,
    );
    expect(screen.queryByText(GATE_MESSAGES.cancelled)).toBeNull();
    expect(screen.getByLabelText('Approve').props.accessibilityState).toMatchObject({ disabled: false });
  });

  it('treats a thrown confirmation as failed and unlocks the decision', async () => {
    const confirm = fakeConfirm().mockRejectedValueOnce(new Error('unexpected failure'));
    const { onApprove } = await setup({ confirm });
    await fireEvent.press(screen.getByLabelText('Approve'));
    await screen.findByText(GATE_MESSAGES.failed);
    expect(onApprove).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Approve').props.accessibilityState).toMatchObject({ disabled: false });
    await fireEvent.press(screen.getByLabelText('Approve'));
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));
  });
});
