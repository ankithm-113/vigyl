import { act, fireEvent, render, screen } from '@testing-library/react-native';
import * as Haptics from 'expo-haptics';
import { HITLModal, type HITLModalProps } from '../components/HITLModal';
import { useCommandStore } from '../stores/commandStore';
import { type ConnectionStatus, useConnectionStore } from '../stores/connectionStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { usePaywallStore } from '../stores/paywallStore';
import type { BillingStatus } from '../lib/billing';
import { HomeScreen } from './HomeScreen';

jest.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../components/HITLModal', () => {
  const React = require('react') as typeof import('react');
  const { View, Text, Pressable } = require('react-native') as typeof import('react-native');
  return {
    HITLModal: jest.fn((props: HITLModalProps) => React.createElement(
      View,
      null,
      React.createElement(Text, null, props.request),
      React.createElement(Pressable, {
        accessibilityRole: 'button',
        onPress: () => props.onApprove(props.approval.approvalId),
      }, React.createElement(Text, null, 'Approve')),
      React.createElement(Pressable, {
        accessibilityRole: 'button',
        onPress: () => props.onDeny(props.approval.approvalId),
      }, React.createElement(Text, null, 'Deny')),
    )),
  };
});

const workspace = { id: 'office', name: 'Office server', host: 'example.test', port: 8472, deviceId: 'device-1', plaintextConfirmedHost: 'example.test' };
const approval = { approvalId: 'daemon-approval', message: 'Confirm the action', reasons: ['Requires confirmation'] };
const actions = { send: jest.fn(), approve: jest.fn(), deny: jest.fn() };

beforeEach(() => {
  jest.clearAllMocks();
  usePaywallStore.getState().clear();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  useConnectionStore.getState().reset();
  useCommandStore.getState().setWorkspace(null);
  useCommandStore.getState().clear();
});

function selectWorkspace(status: ConnectionStatus = 'connected') {
  useWorkspaceStore.setState({
    workspaces: [{ ...workspace, id: 'other', name: 'Other server' }, workspace],
    activeId: workspace.id,
    loaded: true,
  });
  useCommandStore.getState().setWorkspace(workspace.id);
  const connection = useConnectionStore.getState();
  connection.setWorkspace(workspace.id);
  const token = connection.beginConnection(workspace.id)!;
  connection.setStatus(token, status);
  return token;
}

test('shows the active workspace and commands from the store, including updates', async () => {
  selectWorkspace();
  const commands = useCommandStore.getState();
  commands.addCommand('check status', 'request-1');
  commands.appendOutput('request-1', 'Ready');
  await render(<HomeScreen actions={actions} />);
  expect(screen.getByText('VIGYL')).toBeTruthy();
  expect(screen.getByText('Office server')).toBeTruthy();
  expect(screen.queryByText('Other server')).toBeNull();
  expect(screen.getByText('check status')).toBeTruthy();
  expect(screen.getByText('Ready')).toBeTruthy();
  expect(screen.queryByText('Server is ready. Try a command:')).toBeNull();
  await act(() => commands.addCommand('build project', 'request-2'));
  expect(screen.getByText('build project')).toBeTruthy();
});

const statuses: ConnectionStatus[] = ['idle', 'connecting', 'connected', 'reconnecting', 'unauthorized'];

test.each(statuses)('only enables the bar when connected (%s)', async (status) => {
  selectWorkspace(status);
  await render(<HomeScreen actions={actions} />);
  const input = screen.getByLabelText('Command input');
  const button = screen.getByRole('button', { name: 'Send command' });
  expect(input).toHaveProp('editable', status === 'connected');
  if (status === 'connected') {
    expect(button).toBeEnabled();
    expect(screen.getByText('Server is ready. Try a command:')).toBeTruthy();
    expect(screen.getByText('run the tests')).toBeTruthy();
    expect(screen.getByText('show disk usage')).toBeTruthy();
    expect(screen.getByText('what changed on main?')).toBeTruthy();
  } else {
    expect(button).toBeDisabled();
    expect(screen.queryByText('Server is ready. Try a command:')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Fill command: run the tests' })).toBeNull();
  }
});

test('hides the ready state on disconnect and after the first command', async () => {
  const token = selectWorkspace();
  await render(<HomeScreen actions={actions} />);
  expect(screen.getByText('Server is ready. Try a command:')).toBeTruthy();

  await act(() => useConnectionStore.getState().setStatus(token, 'reconnecting'));
  expect(screen.queryByText('Server is ready. Try a command:')).toBeNull();

  await act(() => useConnectionStore.getState().setStatus(token, 'connected'));
  expect(screen.getByText('Server is ready. Try a command:')).toBeTruthy();

  await act(() => useCommandStore.getState().addCommand('check status', 'request-1'));
  expect(screen.getByText('check status')).toBeTruthy();
  expect(screen.queryByText('Server is ready. Try a command:')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Fill command: run the tests' })).toBeNull();
});

test('prefills an editable draft without sending until the send button is pressed', async () => {
  selectWorkspace();
  await render(<HomeScreen actions={actions} />);
  await fireEvent.press(screen.getByRole('button', { name: 'Fill command: run the tests' }));
  expect(screen.getByLabelText('Command input')).toHaveProp('value', 'run the tests');
  await fireEvent.press(screen.getByRole('button', { name: 'Fill command: show disk usage' }));
  expect(screen.getByLabelText('Command input')).toHaveProp('value', 'show disk usage');
  expect(actions.send).not.toHaveBeenCalled();
  expect(Haptics.impactAsync).not.toHaveBeenCalled();

  await fireEvent.changeText(screen.getByLabelText('Command input'), 'show local disk usage');
  await fireEvent.press(screen.getByRole('button', { name: 'Send command' }));
  expect(actions.send).toHaveBeenCalledTimes(1);
  expect(actions.send).toHaveBeenCalledWith('show local disk usage');
  expect(screen.getByLabelText('Command input')).toHaveProp('value', '');
});

test('does not show the ready state without a selected server and with no commands', async () => {
  selectWorkspace();
  useWorkspaceStore.setState({ activeId: null });
  await render(<HomeScreen actions={actions} />);
  expect(screen.getByText('No workspace selected. Add or select a server under SERVERS.')).toBeTruthy();
  expect(screen.queryByText('Server is ready. Try a command:')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Fill command: run the tests' })).toBeNull();
});

test('sends through the injected action with light haptic feedback', async () => {
  const token = selectWorkspace();
  await render(<HomeScreen actions={actions} />);
  await fireEvent.changeText(screen.getByLabelText('Command input'), '  build project  ');
  await fireEvent.press(screen.getByRole('button', { name: 'Send command' }));
  expect(actions.send).toHaveBeenCalledWith('build project');
  expect(Haptics.impactAsync).toHaveBeenCalledWith(Haptics.ImpactFeedbackStyle.Light);
  await act(() => useConnectionStore.getState().setStatus(token, 'reconnecting'));
  expect(screen.getByRole('button', { name: 'Send command' })).toBeDisabled();
});

test('sends even if haptics are unavailable', async () => {
  selectWorkspace();
  jest.mocked(Haptics.impactAsync).mockRejectedValueOnce(new Error('Haptics unavailable'));
  await render(<HomeScreen actions={actions} />);
  await fireEvent.changeText(screen.getByLabelText('Command input'), 'check status');
  await fireEvent.press(screen.getByRole('button', { name: 'Send command' }));
  expect(actions.send).toHaveBeenCalledWith('check status');
});

test('gives credential guidance when the connection is unauthorized', async () => {
  selectWorkspace('unauthorized');
  await render(<HomeScreen actions={actions} />);
  expect(screen.getByText('UNAUTHORIZED')).toBeTruthy();
  expect(screen.getByText('The server refused this device. Check the device id and secret under SERVERS.')).toBeTruthy();
});

test('shows a no-workspace message instead of the command list', async () => {
  const commands = useCommandStore.getState();
  commands.setWorkspace(workspace.id);
  commands.addCommand('old server command', 'old-request');
  await render(<HomeScreen actions={actions} />);
  expect(screen.getByText('No workspace selected. Add or select a server under SERVERS.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Send command' })).toBeDisabled();
  expect(screen.queryByText('old server command')).toBeNull();
  expect(HITLModal).not.toHaveBeenCalled();
});

test('shows the newest approval and forwards the entry id and daemon approval id', async () => {
  selectWorkspace();
  const commands = useCommandStore.getState();
  commands.addCommand('first action', 'request-old');
  commands.markAwaitingApproval('request-old', { ...approval, approvalId: 'older-approval' });
  commands.addCommand('second action', 'request-new');
  commands.markAwaitingApproval('request-new', approval);

  await render(<HomeScreen actions={actions} />);
  const props = jest.mocked(HITLModal).mock.lastCall?.[0];
  expect(props?.approval).toEqual(approval);
  expect(props?.request).toBe('second action');
  await fireEvent.press(screen.getByRole('button', { name: 'Approve' }));
  expect(actions.approve).toHaveBeenCalledTimes(1);
  expect(actions.approve).toHaveBeenCalledWith('request-new', 'daemon-approval');
  await fireEvent.press(screen.getByRole('button', { name: 'Deny' }));
  expect(actions.deny).toHaveBeenCalledTimes(1);
  expect(actions.deny).toHaveBeenCalledWith('request-new', 'daemon-approval');

  await act(() => commands.recordApprovalDecision('request-new', 'approved'));
  expect(jest.mocked(HITLModal).mock.lastCall?.[0].approval.approvalId).toBe('older-approval');
  await act(() => commands.recordApprovalDecision('request-old', 'denied'));
  expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
});

describe('plain ws:// to a LAN server (board task 12)', () => {
  const lan = { id: 'lan', name: 'LAN server', host: '192.168.1.20', port: 8472, deviceId: 'device-9' };

  function showLan(extra: { host?: string; plaintextConfirmedHost?: string } = {}) {
    const confirmPlaintext = jest.fn(async (id: string) => {
      useWorkspaceStore.setState(state => ({
        workspaces: state.workspaces.map(w => (w.id === id ? { ...w, plaintextConfirmedHost: w.host } : w)),
      }));
    });
    useWorkspaceStore.setState({ workspaces: [{ ...lan, ...extra }], activeId: lan.id, loaded: true, confirmPlaintext });
    useCommandStore.getState().setWorkspace(lan.id);
    useConnectionStore.getState().setWorkspace(lan.id);
    return confirmPlaintext;
  }

  test('asks before connecting, naming the host and the missing encryption', async () => {
    showLan();
    await render(<HomeScreen actions={actions} />);
    expect(screen.getByText('Not encrypted')).toBeTruthy();
    expect(screen.getByText(/192[.]168[.]1[.]20 is on your network/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send command' })).toBeDisabled();
  });

  test('the go-ahead is given once, for this server, and the warning goes', async () => {
    const confirmPlaintext = showLan();
    await render(<HomeScreen actions={actions} />);
    await fireEvent.press(screen.getByRole('button', { name: 'Connect to 192.168.1.20 without encryption' }));
    expect(confirmPlaintext).toHaveBeenCalledTimes(1);
    expect(confirmPlaintext).toHaveBeenCalledWith('lan');
    expect(screen.queryByText('Not encrypted')).toBeNull();
    expect(actions.send).not.toHaveBeenCalled();
  });

  test('a confirmed LAN server and a loopback server do not ask', async () => {
    showLan({ plaintextConfirmedHost: '192.168.1.20' });
    const { unmount } = await render(<HomeScreen actions={actions} />);
    expect(screen.queryByText('Not encrypted')).toBeNull();
    await unmount();
    showLan({ host: '127.0.0.1' });
    await render(<HomeScreen actions={actions} />);
    expect(screen.queryByText('Not encrypted')).toBeNull();
  });

  test('a confirmation for a different host still asks', async () => {
    showLan({ host: '192.168.1.21', plaintextConfirmedHost: '192.168.1.20' });
    await render(<HomeScreen actions={actions} />);
    expect(screen.getByText('Not encrypted')).toBeTruthy();
  });
});

const refusal: BillingStatus = {
  message: 'Monthly free command limit reached.',
  plan: 'free', used: 100, limit: 100,
  upgradeUrl: 'https://vigyl.example/pricing',
  checkoutUrl: 'https://billing.example/checkout',
};

test('selected server paywall opens and dismisses without losing the command error', async () => {
  selectWorkspace();
  const commands = useCommandStore.getState();
  commands.addCommand('check status', 'refused-request');
  commands.setStatus('refused-request', 'error', refusal.message);
  await render(<HomeScreen actions={actions} />);
  await act(() => usePaywallStore.getState().show(refusal, workspace.id));
  expect(screen.getByTestId('paywall-modal')).toBeTruthy();
  expect(screen.getByRole('header', { name: 'UPGRADE VIGYL' })).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'CONTINUE ON FREE' }));
  expect(screen.queryByTestId('paywall-modal')).toBeNull();
  expect(usePaywallStore.getState().dismissed).toBe(true);
  expect(screen.getByText(refusal.message!)).toBeTruthy();
  expect(screen.getByText('check status')).toBeTruthy();
  await act(() => usePaywallStore.getState().show(refusal, workspace.id));
  await fireEvent(screen.getByTestId('paywall-modal'), 'requestClose');
  expect(screen.queryByTestId('paywall-modal')).toBeNull();
});

test('only the selected workspace can show its paywall and clearing removes it', async () => {
  selectWorkspace();
  usePaywallStore.getState().show(refusal, 'other');
  await render(<HomeScreen actions={actions} />);
  expect(screen.queryByTestId('paywall-modal')).toBeNull();
  await act(() => usePaywallStore.getState().show(refusal, workspace.id));
  expect(screen.getByTestId('paywall-modal')).toBeTruthy();
  await act(() => usePaywallStore.getState().clear());
  expect(screen.queryByTestId('paywall-modal')).toBeNull();
});
