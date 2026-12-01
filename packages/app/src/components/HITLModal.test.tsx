import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { HITLModal, formatRemaining } from './HITLModal';
import type { ApprovalMetadata } from '../stores/commandStore';

const T0 = 1_764_566_400_000;

function approval(overrides: Partial<ApprovalMetadata> = {}): ApprovalMetadata {
  return {
    approvalId: 'appr-7f3c',
    message: 'This command will delete files.',
    reasons: ['matches rule: rm -rf', 'outside the project directory'],
    expiresAt: T0 + 5 * 60_000,
    ...overrides,
  };
}

async function setup(props: { approval?: ApprovalMetadata; clock?: { t: number } } = {}) {
  const clock = props.clock ?? { t: T0 };
  const onApprove = jest.fn();
  const onDeny = jest.fn();
  const now = () => clock.t;
  const view = await render(
    <HITLModal approval={props.approval ?? approval()} command="rm -rf build" onApprove={onApprove} onDeny={onDeny} now={now} />,
  );
  return { onApprove, onDeny, clock, now, view };
}

afterEach(() => {
  jest.useRealTimers();
});

describe('HITLModal', () => {
  it('shows the command, the message and every reason', async () => {
    await setup();
    expect(screen.getByText('APPROVAL REQUIRED')).toBeTruthy();
    expect(screen.getByLabelText('Command: rm -rf build')).toBeTruthy();
    expect(screen.getByText('This command will delete files.')).toBeTruthy();
    expect(screen.getByText('· matches rule: rm -rf')).toBeTruthy();
    expect(screen.getByText('· outside the project directory')).toBeTruthy();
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
      <HITLModal approval={approval({ approvalId: 'appr-next' })} command="rm -rf dist" onApprove={onApprove} onDeny={onDeny} now={now} />,
    );
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(onApprove.mock.calls).toEqual([['appr-7f3c'], ['appr-next']]);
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
