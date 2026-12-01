import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { useCommandStore } from '../stores/commandStore';
import { useConnectionStore } from '../stores/connectionStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { HomeScreen } from './HomeScreen';

// The real HITLModal inside the real HomeScreen, driven only through the
// stores, the way the Day 7 hook will drive it. HomeScreen.test.tsx stubs the
// modal to test HomeScreen's own wiring; this proves the two fit together.

jest.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../hooks/useBiometric', () => ({
  requireBiometric: jest.fn().mockResolvedValue({ ok: true, method: 'device' }),
}));

const workspace = { id: 'office', name: 'Office server', host: 'example.test', port: 8472, deviceId: 'device-1', plaintextConfirmedHost: 'example.test' };
const actions = { send: jest.fn(), approve: jest.fn(), deny: jest.fn() };

beforeEach(() => {
  jest.clearAllMocks();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  useConnectionStore.getState().reset();
  useCommandStore.getState().setWorkspace(null);
  useCommandStore.getState().clear();

  useWorkspaceStore.setState({ workspaces: [workspace], activeId: workspace.id, loaded: true });
  useCommandStore.getState().setWorkspace(workspace.id);
  const connection = useConnectionStore.getState();
  connection.setWorkspace(workspace.id);
  connection.setStatus(connection.beginConnection(workspace.id)!, 'connected');
});

function awaitApproval(requestId: string, approvalId: string, text = 'clean up the build folder', command = 'rm -rf build') {
  const store = useCommandStore.getState();
  store.addCommand(text, requestId);
  store.markAwaitingApproval(requestId, {
    approvalId,
    message: 'This command will delete files.',
    command,
    reasons: ['matches rule: rm -rf'],
    expiresAt: Date.now() + 5 * 60_000,
  });
}

test('an approval in the store opens the real modal, and Approve reaches actions with both ids', async () => {
  awaitApproval('request-A', 'daemon-approval-1');
  await render(<HomeScreen actions={actions} />);

  expect(screen.getByText('APPROVAL REQUIRED')).toBeTruthy();
  expect(screen.getByText('· matches rule: rm -rf')).toBeTruthy();
  // What will run is the daemon's command, not what the user typed.
  expect(screen.getByLabelText('Will run: rm -rf build')).toBeTruthy();
  expect(screen.getByLabelText('You asked: clean up the build folder')).toBeTruthy();
  await fireEvent.press(screen.getByLabelText('Approve'));
  await waitFor(() => expect(actions.approve).toHaveBeenCalledTimes(1));
  expect(actions.approve).toHaveBeenCalledWith('request-A', 'daemon-approval-1');
});

test('Deny reaches actions with both ids, and the entry then shows as denied, not success', async () => {
  awaitApproval('request-A', 'daemon-approval-1');
  await render(<HomeScreen actions={actions} />);

  await fireEvent.press(screen.getByLabelText('Deny'));
  expect(actions.deny).toHaveBeenCalledWith('request-A', 'daemon-approval-1');

  // What the Day 7 hook will do with the daemon's reply to the deny.
  const store = useCommandStore.getState();
  store.linkRequest('request-D', 'request-A');
  store.recordApprovalDecision('request-D', 'denied');
  store.setStatus('request-D', 'success', 'Denied.');
  await screen.findByText('Denied.');
  expect(screen.queryByText('APPROVAL REQUIRED')).toBeNull();
  expect(screen.getByLabelText('Denied')).toBeTruthy();
  expect(screen.queryByLabelText('Success')).toBeNull();
});

test('with two approvals waiting, the newest is shown', async () => {
  awaitApproval('request-A', 'daemon-approval-old', 'clean old', 'rm -rf old');
  awaitApproval('request-B', 'daemon-approval-new', 'clean new', 'rm -rf new');
  await render(<HomeScreen actions={actions} />);

  expect(screen.getByLabelText('Will run: rm -rf new')).toBeTruthy();
  await fireEvent.press(screen.getByLabelText('Approve'));
  await waitFor(() => expect(actions.approve).toHaveBeenCalledWith('request-B', 'daemon-approval-new'));
});

test('switching workspace clears a pending approval from the screen', async () => {
  awaitApproval('request-A', 'daemon-approval-1');
  await render(<HomeScreen actions={actions} />);
  expect(screen.getByText('APPROVAL REQUIRED')).toBeTruthy();

  useWorkspaceStore.setState({ workspaces: [workspace, { ...workspace, id: 'home', name: 'Home' }], activeId: 'home' });
  useCommandStore.getState().setWorkspace('home');
  await screen.findByText('Home');
  expect(screen.queryByText('APPROVAL REQUIRED')).toBeNull();
});

test('while disconnected the modal hides and a note says the approval is held; it returns on reconnect', async () => {
  awaitApproval('request-A', 'daemon-approval-1');
  await render(<HomeScreen actions={actions} />);
  expect(screen.getByText('APPROVAL REQUIRED')).toBeTruthy();

  const connection = useConnectionStore.getState();
  const token = connection.connectionId;
  connection.setStatus(token, 'reconnecting');
  await screen.findByText(/An approval is waiting/);
  expect(screen.queryByText('APPROVAL REQUIRED')).toBeNull();

  useConnectionStore.getState().setStatus(token, 'connected');
  await screen.findByText('APPROVAL REQUIRED');
  await fireEvent.press(screen.getByLabelText('Approve'));
  await waitFor(() => expect(actions.approve).toHaveBeenCalledWith('request-A', 'daemon-approval-1'));
});

test('the countdown runs on the daemon clock, not the phone clock', async () => {
  // The phone is 3 minutes behind the daemon: a deadline 4 minutes away on the
  // daemon clock has only 4 minutes left, not 7.
  const connection = useConnectionStore.getState();
  connection.setServerTime(connection.connectionId, Date.now() + 3 * 60_000);
  const store = useCommandStore.getState();
  store.addCommand('clean up', 'request-A');
  store.markAwaitingApproval('request-A', {
    approvalId: 'daemon-approval-1',
    message: 'Delete the build folder.',
    reasons: [],
    command: 'rm -rf build',
    expiresAt: Date.now() + 3 * 60_000 + 4 * 60_000,
  });
  await render(<HomeScreen actions={actions} />);
  expect(screen.getByText(/Expires in 4:0[0-9]|Expires in 3:5[0-9]/)).toBeTruthy();
});

test('the typed command stays when the connection refuses it', async () => {
  const refusing = { send: jest.fn(() => false), approve: jest.fn(() => true), deny: jest.fn(() => true) };
  await render(<HomeScreen actions={refusing} />);
  await fireEvent.changeText(screen.getByLabelText('Command input'), 'npm test');
  await fireEvent.press(screen.getByLabelText('Send command'));
  expect(refusing.send).toHaveBeenCalledWith('npm test');
  expect(screen.getByLabelText('Command input').props.value).toBe('npm test');
});
