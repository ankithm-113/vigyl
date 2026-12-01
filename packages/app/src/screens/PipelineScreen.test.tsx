import { act, render, screen, within } from '@testing-library/react-native';
import { useCommandStore } from '../stores/commandStore';
import { type ConnectionState, type ConnectionStatus, IDLE_AGENTS, useConnectionStore } from '../stores/connectionStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { PipelineScreen } from './PipelineScreen';

type AgentState = ConnectionState['agentState'];

const office = { id: 'office', name: 'Office server', host: 'office.test', port: 8472, deviceId: 'device-1' };
const home = { id: 'home', name: 'Home server', host: 'home.test', port: 8472, deviceId: 'device-2' };

beforeEach(() => {
  jest.clearAllMocks();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  useConnectionStore.getState().reset();
  useCommandStore.getState().setWorkspace(null);
  useCommandStore.getState().clear();
});

function selectWorkspace(status: ConnectionStatus = 'connected') {
  useWorkspaceStore.setState({ workspaces: [home, office], activeId: office.id, loaded: true });
  useCommandStore.getState().setWorkspace(office.id);
  const connection = useConnectionStore.getState();
  connection.setWorkspace(office.id);
  const token = connection.beginConnection(office.id)!;
  connection.setStatus(token, status);
  return token;
}

test('shows the four idle agents in pipeline order with their descriptions and labels', async () => {
  selectWorkspace();
  await render(<PipelineScreen />);
  expect(screen.getByRole('header', { name: 'AGENT PIPELINE' })).toBeTruthy();
  expect(screen.getByText('Real-time view of your infrastructure agents')).toBeTruthy();
  const labels = [
    'SUPERVISOR: Waiting for command',
    'MACHINE PEER: Idle',
    'MONITOR: Watching stream',
    'MCP GUY: Ready',
  ];
  expect(screen.getAllByLabelText(/^(SUPERVISOR|MACHINE PEER|MONITOR|MCP GUY):/).map(card => card.props.accessibilityLabel))
    .toEqual(labels);
  for (const label of ['Waiting for command', 'Idle', 'Watching stream', 'Ready']) {
    expect(screen.getByText(label)).toBeTruthy();
  }
  for (const description of [
    'Intent parsing · Command routing',
    'Command execution · Self-healing',
    'PTY stream watching · Error classification',
    'Firebase · GitHub · Database',
  ]) {
    expect(screen.getByText(description)).toBeTruthy();
  }
  expect(screen.queryByText(/SLM/i)).toBeNull();
});

const stateCases: [Partial<AgentState>, string, string][] = [
  [{ supervisor: 'idle' }, 'SUPERVISOR', 'Waiting for command'],
  [{ supervisor: 'parsing' }, 'SUPERVISOR', 'Parsing natural language...'],
  [{ supervisor: 'routing' }, 'SUPERVISOR', 'Routing to agent...'],
  [{ machinePeer: 'idle' }, 'MACHINE PEER', 'Idle'],
  [{ machinePeer: 'executing' }, 'MACHINE PEER', 'Executing command...'],
  [{ machinePeer: 'healing' }, 'MACHINE PEER', 'Self-healing in progress...'],
  [{ monitor: 'idle' }, 'MONITOR', 'Watching stream'],
  [{ monitor: 'watching' }, 'MONITOR', 'Monitoring output...'],
  [{ monitor: 'classifying' }, 'MONITOR', 'Classifying error...'],
  [{ mcpGuy: 'idle' }, 'MCP GUY', 'Ready'],
  [{ mcpGuy: 'calling' }, 'MCP GUY', 'Calling MCP tool...'],
  [{ mcpGuy: 'done' }, 'MCP GUY', 'Tool call complete'],
];

test.each(stateCases)('%j renders %s: %s', async (state, name, label) => {
  const token = selectWorkspace();
  useConnectionStore.getState().setAgentState(token, { ...IDLE_AGENTS, ...state });
  await render(<PipelineScreen />);
  expect(within(screen.getByLabelText(name + ': ' + label)).getByText(label)).toBeTruthy();
  expect(screen.queryByText(/SLM/i)).toBeNull();
});

test('updates agent labels and connector lights live from the connection store', async () => {
  const token = selectWorkspace();
  await render(<PipelineScreen />);
  const connectors = ['supervisor', 'machinePeer', 'monitor'];
  for (const agent of connectors) {
    expect(screen.getByTestId('pipeline-connector-' + agent)).toHaveStyle({ backgroundColor: '#1a1a1a' });
  }
  expect(screen.queryByTestId('pipeline-connector-mcpGuy')).toBeNull();

  await act(() => useConnectionStore.getState().setAgentState(token, { ...IDLE_AGENTS, machinePeer: 'executing' }));
  expect(screen.getByLabelText('MACHINE PEER: Executing command...')).toBeTruthy();
  expect(screen.queryByText('Idle')).toBeNull();
  expect(screen.getByTestId('pipeline-connector-machinePeer')).toHaveStyle({ backgroundColor: '#333' });
  expect(screen.getByTestId('pipeline-connector-supervisor')).toHaveStyle({ backgroundColor: '#1a1a1a' });
  expect(screen.getByTestId('pipeline-connector-monitor')).toHaveStyle({ backgroundColor: '#1a1a1a' });

  await act(() => useConnectionStore.getState().setAgentState(token, { ...IDLE_AGENTS, monitor: 'classifying' }));
  expect(screen.getByLabelText('MONITOR: Classifying error...')).toBeTruthy();
  expect(screen.getByTestId('pipeline-connector-machinePeer')).toHaveStyle({ backgroundColor: '#1a1a1a' });
  expect(screen.getByTestId('pipeline-connector-monitor')).toHaveStyle({ backgroundColor: '#333' });

  await act(() => useConnectionStore.getState().setStatus(token, 'reconnecting'));
  expect(screen.getAllByText('Not connected')).toHaveLength(4);
  expect(screen.getByText('RECONNECTING')).toBeTruthy();
  expect(screen.getByTestId('pipeline-connector-monitor')).toHaveStyle({ backgroundColor: '#1a1a1a' });
});

const statuses: [ConnectionStatus, string, string][] = [
  ['idle', 'OFFLINE', 'Offline'],
  ['connecting', 'CONNECTING', 'Connecting'],
  ['connected', 'LIVE', 'Connected'],
  ['reconnecting', 'RECONNECTING', 'Reconnecting'],
  ['unauthorized', 'UNAUTHORIZED', 'Unauthorized'],
];

test.each(statuses)('shows the CMD badge for %s', async (status, text, label) => {
  selectWorkspace(status);
  await render(<PipelineScreen />);
  expect(screen.getByText(text)).toBeTruthy();
  expect(screen.getByLabelText(label)).toBeTruthy();
  expect(screen.queryAllByText('Not connected')).toHaveLength(status === 'connected' ? 0 : 4);
  for (const name of ['SUPERVISOR', 'MACHINE PEER', 'MONITOR', 'MCP GUY']) {
    if (status !== 'connected') {
      expect(screen.getByLabelText(name + ': not connected')).toBeTruthy();
    }
  }
  const refusal = screen.queryByText('The server refused this device. Check the device id and secret under SERVERS.');
  if (status === 'unauthorized') {
    expect(refusal).toBeTruthy();
  } else {
    expect(refusal).toBeNull();
  }
});

test('shows the active server name and follows workspace selection', async () => {
  selectWorkspace();
  await render(<PipelineScreen />);
  expect(screen.getByText(office.name)).toBeTruthy();
  expect(screen.queryByText(home.name)).toBeNull();
  await act(() => useWorkspaceStore.getState().setActive(home.id));
  expect(screen.getByText(home.name)).toBeTruthy();
  expect(screen.queryByText(office.name)).toBeNull();
});

test('shows no server selected when there is no active workspace', async () => {
  await render(<PipelineScreen />);
  expect(screen.getByText('No server selected')).toBeTruthy();
  expect(screen.getByText('OFFLINE')).toBeTruthy();
  expect(screen.getAllByText('Not connected')).toHaveLength(4);
});

test('falls back to raw text for an unknown state', async () => {
  selectWorkspace();
  // The real store rejects unknown states; inject a future state to exercise only the UI fallback.
  useConnectionStore.setState({ agentState: { ...IDLE_AGENTS, supervisor: 'future-state' } as unknown as AgentState });
  await render(<PipelineScreen />);
  expect(screen.getByText('future-state')).toBeTruthy();
  expect(screen.getByLabelText('SUPERVISOR: future-state')).toBeTruthy();
});
