import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { HITLModal } from './HITLModal';
import { GATE_MESSAGES, type GateResult } from '../lib/biometricGate';
import { CODE_MISSING } from '../lib/stepUp';
import type { ApprovalMetadata } from '../stores/commandStore';

// Part 3: step-up codes (139) and purchase cards (179) on the approval card.

const T0 = 1_764_566_400_000;
const OK: GateResult = { ok: true, method: 'device' };
const CANCELLED: GateResult = { ok: false, reason: 'cancelled', message: GATE_MESSAGES.cancelled };

function approval(overrides: Partial<ApprovalMetadata> = {}): ApprovalMetadata {
  return {
    approvalId: 'appr-stepup',
    message: 'Deploy to production.',
    reasons: ['step-up: rule prod'],
    expiresAt: T0 + 5 * 60_000,
    command: 'deploy prod',
    stepUp: { factor: 'totp', rule: 'prod' },
    ...overrides,
  } as ApprovalMetadata;
}

const PURCHASE_ID = 'pur_' + 'Ab3_x-Ab3_x-Ab3_';
const purchase = (message = 'Pay 49.00 USD to cloud-host for 2 extra build runners. Reason: queue is 40 min long (incident INC-42).') => approval({
  approvalId: 'appr-purchase', stepUp: undefined, command: 'purchase ' + PURCHASE_ID, message,
  reasons: ['it spends money: 49.00 USD to cloud-host', 'a purchase is approved only in the Vigyl app'],
});

async function setup(props: { approval?: ApprovalMetadata; confirm?: jest.Mock; confirmOnOpen?: boolean } = {}) {
  const onApprove = jest.fn();
  const onDeny = jest.fn();
  const order: string[] = [];
  const confirm = props.confirm ?? jest.fn(async () => { order.push('biometric'); return OK; });
  onApprove.mockImplementation((...args: unknown[]) => { order.push('approve ' + JSON.stringify(args)); });
  const onConfirmOnOpen = jest.fn();
  await render(
    <HITLModal
      approval={props.approval ?? approval()}
      request="ship it"
      onApprove={onApprove}
      onDeny={onDeny}
      now={() => T0}
      confirm={confirm}
      confirmOnOpen={props.confirmOnOpen ?? false}
      onConfirmOnOpen={onConfirmOnOpen}
    />,
  );
  return { onApprove, onDeny, confirm, order, onConfirmOnOpen };
}

describe('step-up code', () => {
  it('asks for the code; without it there is no prompt and nothing is sent', async () => {
    const { onApprove, confirm } = await setup();
    expect(screen.getByLabelText('Step-up code')).toBeTruthy();
    expect(screen.getByText(/enter the 6-digit code/)).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(await screen.findByText(CODE_MISSING)).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText('Step-up code'), '1234');
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(confirm).not.toHaveBeenCalled();
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('the biometric runs first, then the code is sent once with the approve, and the field is cleared', async () => {
    const { onApprove, order } = await setup();
    await fireEvent.changeText(screen.getByLabelText('Step-up code'), '13 57-90');
    expect(screen.getByLabelText('Step-up code').props.value).toBe('135790');
    expect(screen.getByLabelText('Step-up code').props.secureTextEntry).toBe(true);
    await fireEvent.press(screen.getByLabelText('Approve'));
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));
    expect(order).toEqual(['biometric', 'approve ["appr-stepup",{"totp":"135790"}]']);
    expect(screen.getByLabelText('Step-up code').props.value).toBe('');
  });

  it('a failed or cancelled biometric never sends the code', async () => {
    const confirm = jest.fn(async () => CANCELLED);
    const { onApprove } = await setup({ confirm });
    await fireEvent.changeText(screen.getByLabelText('Step-up code'), '135790');
    await fireEvent.press(screen.getByLabelText('Approve'));
    expect(await screen.findByText(GATE_MESSAGES.cancelled)).toBeTruthy();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('a code cleared while the prompt is up is not sent', async () => {
    let finish!: (result: GateResult) => void;
    const confirm = jest.fn(() => new Promise<GateResult>(resolve => { finish = resolve; }));
    const { onApprove, onDeny } = await setup({ confirm });
    await fireEvent.changeText(screen.getByLabelText('Step-up code'), '135790');
    await fireEvent.press(screen.getByLabelText('Approve'));
    // Deny while confirming: the prompt's late success must not approve.
    await fireEvent.press(screen.getByLabelText('Deny'));
    await act(async () => { finish(OK); });
    expect(onApprove).not.toHaveBeenCalled();
    expect(onDeny).toHaveBeenCalledWith('appr-stepup');
  });

  it("'either' with no code approves without one (a second approver may finish it)", async () => {
    const { onApprove } = await setup({ approval: approval({ stepUp: { factor: 'either', rule: 'prod' } }) });
    await fireEvent.press(screen.getByLabelText('Approve'));
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));
    expect(onApprove.mock.calls[0]).toEqual(['appr-stepup']);
  });

  it("'second_approver' shows no code field", async () => {
    await setup({ approval: approval({ stepUp: { factor: 'second_approver', rule: 'prod' } }) });
    expect(screen.queryByLabelText('Step-up code')).toBeNull();
    expect(screen.getByText(/second, different approver/)).toBeTruthy();
  });

  it("shows the daemon's refusal while the approval stays open", async () => {
    await setup({ approval: approval({ notice: 'This approval needs step-up: ... It is still waiting.' }) });
    expect(screen.getByTestId('approval-notice')).toHaveTextContent('This approval needs step-up: ... It is still waiting.');
    expect(screen.getByLabelText('Approve')).not.toBeDisabled();
  });

  it('an approval without step-up is unchanged: no field, approve with the id only', async () => {
    const { onApprove } = await setup({ approval: approval({ stepUp: undefined }) });
    expect(screen.queryByText('STEP-UP')).toBeNull();
    await fireEvent.press(screen.getByLabelText('Approve'));
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));
    expect(onApprove.mock.calls[0]).toEqual(['appr-stepup']);
  });
});

describe('purchase card', () => {
  it('shows item, amount, payee, reason and incident, destructive-styled', async () => {
    await setup({ approval: purchase() });
    expect(screen.getByText('PURCHASE: SPENDS MONEY')).toBeTruthy();
    for (const [label, value] of [['item', '2 extra build runners'], ['amount', '49.00 USD'], ['payee', 'cloud-host'], ['reason', 'queue is 40 min long'], ['incident', 'INC-42']]) {
      expect(screen.getByLabelText(label + ', ' + value)).toBeTruthy();
    }
    expect(screen.getByTestId('purchase-card')).toHaveStyle({ borderColor: '#ff4e4e' });
    expect(screen.getByLabelText('Approve purchase')).toHaveStyle({ backgroundColor: '#ff4e4e' });
    expect(screen.getByLabelText('Will run: purchase ' + PURCHASE_ID)).toBeTruthy();
  });

  it('text that does not read is still a destructive purchase, with a warning', async () => {
    await setup({ approval: purchase('Pay someone something.') });
    expect(screen.getByText('PURCHASE: SPENDS MONEY')).toBeTruthy();
    expect(screen.getByText(/could not be read/)).toBeTruthy();
    expect(screen.getByText('Pay someone something.')).toBeTruthy();
  });

  it('is never confirmed from outside its card: confirmOnOpen does nothing', async () => {
    const { confirm, onApprove, onConfirmOnOpen } = await setup({ approval: purchase(), confirmOnOpen: true });
    // The focus is consumed, so it is not retried, but no prompt starts.
    expect(onConfirmOnOpen).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('approving on the card needs the biometric', async () => {
    const { confirm, onApprove, order } = await setup({ approval: purchase() });
    await fireEvent.press(screen.getByLabelText('Approve purchase'));
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['biometric', 'approve ["appr-purchase"]']);
  });

  it('a non-purchase approval still auto-prompts from a notification', async () => {
    const { confirm } = await setup({ approval: approval({ stepUp: undefined }), confirmOnOpen: true });
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  });
});
