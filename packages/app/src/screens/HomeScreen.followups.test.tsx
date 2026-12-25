import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { useApprovalFocusStore } from '../stores/approvalFocusStore';
import { useCommandStore } from '../stores/commandStore';
import { useConnectionStore } from '../stores/connectionStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { requireBiometric } from '../hooks/useBiometric';
import { HomeScreen } from './HomeScreen';

// Part 3 follow-ups in the real HomeScreen with the real card: step-up codes,
// purchases from a notification, and the image attach button.

jest.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../hooks/useBiometric', () => ({
  requireBiometric: jest.fn().mockResolvedValue({ ok: true, method: 'device' }),
}));

const workspace = { id: 'office', name: 'Office server', host: 'example.test', port: 8472, deviceId: 'device-1', plaintextConfirmedHost: 'example.test' };

beforeEach(() => {
  jest.clearAllMocks();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  useConnectionStore.getState().reset();
  useCommandStore.getState().setWorkspace(null);
  useCommandStore.getState().clear();
  useApprovalFocusStore.getState().clear();
  useWorkspaceStore.setState({ workspaces: [workspace], activeId: workspace.id, loaded: true });
  useCommandStore.getState().setWorkspace(workspace.id);
  const connection = useConnectionStore.getState();
  connection.setWorkspace(workspace.id);
  connection.setStatus(connection.beginConnection(workspace.id)!, 'connected');
});

test('a step-up approval: the code reaches actions.approve after the biometric, and is not kept in the store', async () => {
  const store = useCommandStore.getState();
  store.addCommand('deploy prod', 'request-A');
  store.markAwaitingApproval('request-A', {
    approvalId: 'daemon-approval-1', message: 'Deploy.', command: 'deploy prod', reasons: [],
    expiresAt: Date.now() + 5 * 60_000, stepUp: { factor: 'totp', rule: 'prod' },
  });
  const actions = { send: jest.fn(), approve: jest.fn(), deny: jest.fn() };
  await render(<HomeScreen actions={actions} />);
  await fireEvent.changeText(screen.getByLabelText('Step-up code'), '864201');
  await fireEvent.press(screen.getByLabelText('Approve'));
  await waitFor(() => expect(actions.approve).toHaveBeenCalledTimes(1));
  expect(requireBiometric).toHaveBeenCalledTimes(1);
  expect(actions.approve).toHaveBeenCalledWith('request-A', 'daemon-approval-1', { totp: '864201' });
  expect(JSON.stringify(useCommandStore.getState().commands).includes('864201')).toBe(false);
});

test('"Approve on phone" for a purchase opens its card without a prompt', async () => {
  const store = useCommandStore.getState();
  store.addCommand('buy runners', 'request-P');
  store.markAwaitingApproval('request-P', {
    approvalId: 'daemon-purchase-1', message: 'Pay 49.00 USD to cloud-host for runners. Reason: queue.',
    command: 'purchase pur_' + 'Ab3_x-Ab3_x-Ab3_', reasons: [], expiresAt: Date.now() + 5 * 60_000,
  });
  useApprovalFocusStore.getState().focus('daemon-purchase-1', true);
  const actions = { send: jest.fn(), approve: jest.fn(), deny: jest.fn() };
  await render(<HomeScreen actions={actions} />);
  expect(screen.getByText('PURCHASE: SPENDS MONEY')).toBeTruthy();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(requireBiometric).not.toHaveBeenCalled();
  expect(actions.approve).not.toHaveBeenCalled();
});

test('the attach button appears only when the server offers images', async () => {
  const diagnoseImage = jest.fn().mockResolvedValue('Looks like a 502.');
  const pickImage = jest.fn().mockResolvedValue({ mime: 'image/png', base64: 'iVBORw0KGgoAAAA' });
  const without = { send: jest.fn(), approve: jest.fn(), deny: jest.fn(), features: () => ['alerts'], diagnoseImage };
  const view = await render(<HomeScreen actions={without} pickImage={pickImage} />);
  expect(screen.queryByLabelText('Attach a screenshot')).toBeNull();
  await view.unmount();

  const withImages = { ...without, features: () => ['alerts', 'images'] };
  await render(<HomeScreen actions={withImages} pickImage={pickImage} />);
  await fireEvent.press(screen.getByLabelText('Attach a screenshot'));
  expect(await screen.findByTestId('image-diagnosis')).toHaveTextContent('Looks like a 502.');
  expect(diagnoseImage).toHaveBeenCalledWith('', 'image/png', 'iVBORw0KGgoAAAA');
});
