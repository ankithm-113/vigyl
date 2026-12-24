import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { AppState } from 'react-native';
import { useConnectionStore } from '../stores/connectionStore';
import { useCommandStore } from '../stores/commandStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useAlertStore } from '../stores/alertStore';
import { Navigation } from './index';

jest.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: jest.fn().mockResolvedValue(undefined),
}));

const actions = { send: jest.fn(), approve: jest.fn(), deny: jest.fn() };
const office = { id: 'office', name: 'Office server', host: 'office.test', port: 8472, deviceId: 'device-1', plaintextConfirmedHost: 'office.test' };
const home = { id: 'home', name: 'Home server', host: 'home.test', port: 8472, deviceId: 'device-2', plaintextConfirmedHost: 'home.test' };

beforeEach(() => {
  jest.clearAllMocks();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  useConnectionStore.getState().reset();
  useCommandStore.getState().setWorkspace(null);
  useCommandStore.getState().clear();
});

function selectOffice() {
  useWorkspaceStore.setState({ workspaces: [office, home], activeId: office.id, loaded: true });
  useCommandStore.getState().setWorkspace(office.id);
  const connection = useConnectionStore.getState();
  connection.setWorkspace(office.id);
  const token = connection.beginConnection(office.id)!;
  connection.setStatus(token, 'connected');
  return token;
}

test('shows exactly four tabs and routes to each screen', async () => {
  await render(<Navigation actions={actions} />);
  const tabs = screen.getAllByTestId(/^tab-/);
  expect(tabs).toHaveLength(4);
  for (const [id, label] of [['cmd', 'CMD'], ['agents', 'AGENTS'], ['history', 'HISTORY'], ['servers', 'SERVERS']] as const) {
    expect(within(screen.getByTestId('tab-' + id)).getByText(label)).toBeTruthy();
  }
  expect(screen.getByText('VIGYL')).toBeTruthy();
  await fireEvent.press(screen.getByTestId('tab-agents'));
  expect(await screen.findByText('AGENT PIPELINE')).toBeTruthy();
  await fireEvent.press(screen.getByTestId('tab-history'));
  expect(await screen.findByText('No commands yet')).toBeTruthy();
  await fireEvent.press(screen.getByTestId('tab-servers'));
  expect(await screen.findByText('No servers added yet')).toBeTruthy();
  await fireEvent.press(screen.getByTestId('tab-cmd'));
  expect(await screen.findByText('VIGYL')).toBeTruthy();
});

test('CMD renders HomeScreen and forwards the injected send action', async () => {
  selectOffice();
  await render(<Navigation actions={actions} />);
  expect(screen.getByText('VIGYL')).toBeTruthy();
  await fireEvent.changeText(screen.getByLabelText('Command input'), 'check status');
  await fireEvent.press(screen.getByRole('button', { name: 'Send command' }));
  expect(actions.send).toHaveBeenCalledTimes(1);
  expect(actions.send).toHaveBeenCalledWith('check status');
});

test.each([['Approve', 'approve'], ['Deny', 'deny']] as const)('CMD forwards the %s action', async (label, action) => {
  selectOffice();
  const commands = useCommandStore.getState();
  commands.addCommand('confirm action', 'request-1');
  commands.markAwaitingApproval('request-1', {
    approvalId: 'approval-1',
    command: 'check status',
    message: 'Confirm the action',
    reasons: [],
  });
  await render(<Navigation actions={actions} />);
  await fireEvent.press(screen.getByRole('button', { name: label }));
  expect(actions[action]).toHaveBeenCalledTimes(1);
  expect(actions[action]).toHaveBeenCalledWith('request-1', 'approval-1');
});

test('SERVERS lists workspaces, changes the active workspace and opens AddWorkspace', async () => {
  selectOffice();
  await render(<Navigation actions={actions} />);
  await fireEvent.press(screen.getByTestId('tab-servers'));
  const officeRow = await screen.findByRole('button', { name: 'Office server, office.test:8472, active' });
  const homeRow = screen.getByRole('button', { name: 'Home server, home.test:8472' });
  expect(within(officeRow).getByText('ACTIVE')).toBeTruthy();
  expect(within(homeRow).queryByText('ACTIVE')).toBeNull();
  await fireEvent.press(homeRow);
  expect(useWorkspaceStore.getState().activeId).toBe(home.id);
  expect(within(screen.getByRole('button', { name: 'Home server, home.test:8472, active' })).getByText('ACTIVE')).toBeTruthy();
  expect(within(screen.getByRole('button', { name: 'Office server, office.test:8472' })).queryByText('ACTIVE')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: '+ ADD SERVER' }));
  expect(await screen.findByRole('button', { name: 'CONNECT SERVER' })).toBeTruthy();
});

test('AGENTS requests metrics on each visit without invoking the command action', async () => {
  selectOffice();
  const metrics = jest.fn().mockResolvedValue('unavailable');
  const previous = AppState.currentState;
  AppState.currentState = 'active';
  try {
    await render(<Navigation actions={{ ...actions, metrics }} />);
    expect(metrics).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('tab-agents'));
    expect(await screen.findByText('Metrics unavailable')).toBeTruthy();
    expect(metrics).toHaveBeenCalledTimes(1);
    await fireEvent.press(screen.getByTestId('tab-history'));
    expect(await screen.findByText('No commands yet')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('tab-agents'));
    expect(metrics).toHaveBeenCalledTimes(2);
    expect(actions.send).not.toHaveBeenCalled();
  } finally {
    AppState.currentState = previous;
  }
});

test('AGENTS displays all four current states and reacts to store updates', async () => {
  const token = selectOffice();
  const connection = useConnectionStore.getState();
  connection.setAgentState(token, { supervisor: 'routing', machinePeer: 'executing', monitor: 'watching', mcpGuy: 'calling' });
  await render(<Navigation actions={actions} />);
  await fireEvent.press(screen.getByTestId('tab-agents'));
  expect(await screen.findByText('AGENT PIPELINE')).toBeTruthy();
  for (const label of ['SUPERVISOR', 'MACHINE PEER', 'MONITOR', 'MCP GUY', 'Routing to agent...', 'Executing command...', 'Monitoring output...', 'Calling MCP tool...']) {
    expect(screen.getByText(label)).toBeTruthy();
  }
  await act(() => connection.setAgentState(token, { supervisor: 'parsing', machinePeer: 'healing', monitor: 'classifying', mcpGuy: 'done' }));
  expect(screen.getByText('Self-healing in progress...')).toBeTruthy();
  expect(screen.queryByText('Executing command...')).toBeNull();
});

test('HISTORY lists command text and status newest first', async () => {
  selectOffice();
  const commands = useCommandStore.getState();
  commands.addCommand('first command', 'request-1');
  commands.setStatus('request-1', 'success');
  commands.addCommand('second command', 'request-2');
  commands.setStatus('request-2', 'error');
  await render(<Navigation actions={actions} />);
  await fireEvent.press(screen.getByTestId('tab-history'));
  expect(await screen.findByRole('header', { name: 'HISTORY' })).toBeTruthy();
  expect(screen.getAllByText(/command$/).map(node => node.props.children)).toEqual(['second command', 'first command']);
  expect(screen.getByLabelText('Error')).toHaveTextContent('✗');
  expect(screen.getByLabelText('Success')).toHaveTextContent('✓');
});

test('AGENTS opens the Alerts list, and an error alert shows its banner on CMD', async () => {
  selectOffice();
  useAlertStore.setState(useAlertStore.getInitialState());
  useAlertStore.getState().setWorkspace(office.id);
  await render(<Navigation actions={actions} />);
  await act(async () => {
    useAlertStore.getState().add(office.id, { id: 'a1', source: 'log', level: 'error', title: 'Log errors: api', text: 'ERROR boom', at: '2026-12-24T10:00:00.000Z' });
  });
  expect(screen.getByTestId('alert-banner')).toBeTruthy();
  await fireEvent.press(screen.getByTestId('tab-agents'));
  await fireEvent.press(await screen.findByRole('button', { name: 'Open alerts, 1 recent' }));
  expect(await screen.findByTestId('alert-row-a1')).toBeTruthy();
  expect(screen.getByText('ERROR boom')).toBeTruthy();
});
