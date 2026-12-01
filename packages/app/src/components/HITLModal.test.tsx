import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { HITLModal, formatRemaining } from './HITLModal';
import type { ApprovalMetadata } from '../stores/commandStore';

const T0 = 1_764_566_400_000;

function approval(overrides: Partial<ApprovalMetadata> = {}): ApprovalMetadata {
  return {
    approvalId: 'appr-7f3c',
    message: 'Clean the build folder.',
    reasons: ['matches rule: rm -rf', 'outside the project directory'],
    expiresAt: T0 + 5 * 60_000,
    command: 'rm -rf build',
    ...overrides,
  };
}

async function setup(props: { approval?: ApprovalMetadata; clock?: { t: number }; request?: string } = {}) {
  const clock = props.clock ?? { t: T0 };
  const onApprove = jest.fn();
  const onDeny = jest.fn();
  const now = () => clock.t;
  const view = await render(
    <HITLModal
      approval={props.approval ?? approval()}
      request={props.request ?? 'clean up the build folder'}
      onApprove={onApprove}
      onDeny={onDeny}
      now={now}
    />,
  );
  return { onApprove, onDeny, clock, now, view };
}

afterEach(() => {
  jest.useRealTimers();
});

describe('HITLModal', () => {
  it('shows what will run, the message, every reason, and what the user asked', async () => {
    await setup();
    expect(screen.getByText('APPROVAL REQUIRED')).toBeTruthy();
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
    await fireEvent.press(screen.getByLabelText('Approve'));
    await fireEvent.press(screen.getByLabelText('Deny'));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith('appr-7f3c');
    expect(onDeny).not.toHaveBeenCalled();
  });

  it('sends one decision even when two taps are handled before a re-render', async () => {
    // Found in review: the lock was React state only, which is not updated
    // until the next render. Both presses run inside one act(), so React has
    // no chance to re-render and disable the buttons between them.
    const { onApprove, onDeny } = await setup();
    const approve = screen.getByLabelText('Approve');
    const deny = screen.getByLabelText('Deny');
    await act(async () => {
      void fireEvent.press(approve);
      void fireEvent.press(approve);
      void fireEvent.press(deny);
    });
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onDeny).not.toHaveBeenCalled();
  });

  it('denies with the daemon approvalId, exactly once', async () => {
    const { onApprove, onDeny } = await setup();
    await fireEvent.press(screen.getByLabelText('Deny'));
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onDeny).toHaveBeenCalledTimes(1);
    expect(onDeny).toHaveBeenCalledWith('appr-7f3c');
    expect(onApprove).not.toHaveBeenCalled();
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
    const { onApprove, onDeny } = await setup({ clock });
    expect(screen.getByText('Expires in 0:02')).toBeTruthy();
    clock.t += 2_000;
    await act(async () => {
      jest.advanceTimersByTime(1_000);
    });
    expect(screen.getByText('This approval has expired.')).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onApprove).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Approve').props.accessibilityState).toMatchObject({ disabled: true });
    await fireEvent.press(screen.getByLabelText('Deny'));
    expect(onDeny).toHaveBeenCalledWith('appr-7f3c');
  });

  it('checks the deadline at the moment of the tap, before the countdown notices', async () => {
    // Found in review: the handler trusted the once-a-second display state,
    // so a tap in the gap after expiry still approved.
    const clock = { t: T0 + 5 * 60_000 - 500 };
    const { onApprove } = await setup({ clock });
    expect(screen.getByLabelText('Approve').props.accessibilityState).toMatchObject({ disabled: false });
    clock.t += 1_000; // now past expiry, and no timer has fired
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onApprove).not.toHaveBeenCalled();
    expect(screen.getByText('This approval has expired.')).toBeTruthy();
  });

  it('shows an approval that arrived already expired as expired', async () => {
    const { onApprove } = await setup({ approval: approval({ expiresAt: T0 - 1 }) });
    expect(screen.getByText('This approval has expired.')).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('allows approval when the daemon gave no expiry, and shows no countdown', async () => {
    const { onApprove } = await setup({ approval: approval({ expiresAt: undefined }) });
    expect(screen.queryByText(/Expires in/)).toBeNull();
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onApprove).toHaveBeenCalledWith('appr-7f3c');
  });

  it('leaves out the reasons block when there are none', async () => {
    await setup({ approval: approval({ reasons: [] }) });
    expect(screen.queryByText(/^· /)).toBeNull();
  });

  it('treats a new approvalId as a new decision', async () => {
    const { onApprove, onDeny, now, view } = await setup();
    await fireEvent.press(screen.getByLabelText('Approve'));
    await view.rerender(
      <HITLModal approval={approval({ approvalId: 'appr-next' })} request="tidy" onApprove={onApprove} onDeny={onDeny} now={now} />,
    );
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onApprove.mock.calls).toEqual([['appr-7f3c'], ['appr-next']]);
  });

  it('does not reset a decision when only the clock function changes', async () => {
    const { onApprove, onDeny, view } = await setup();
    await fireEvent.press(screen.getByLabelText('Approve'));
    await view.rerender(
      <HITLModal approval={approval()} request="clean up the build folder" onApprove={onApprove} onDeny={onDeny} now={() => T0 + 1} />,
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

  it('does not promise Face ID before the biometric gate exists', async () => {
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
    await render(<HITLModal approval={approval()} request="clean up" onApprove={onApprove} onDeny={onDeny} now={() => T0} />);
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(screen.getByLabelText('Approve').props.accessibilityState).toMatchObject({ disabled: false });
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onApprove).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Approve').props.accessibilityState).toMatchObject({ disabled: true });
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onApprove).toHaveBeenCalledTimes(2);
  });
});
