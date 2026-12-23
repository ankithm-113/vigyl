import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { ServerInfoRequestError, type ServerInfo } from '../lib/serverInfo';
import { sampleServer } from '../lib/serverInfo.fixture';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { ServerInfoScreen } from './ServerInfoScreen';

beforeEach(() => {
  useWorkspaceStore.setState({ ...useWorkspaceStore.getInitialState(), activeId: 'office' });
});

test('shows the server details and replaces them on refresh', async () => {
  const serverInfo = jest.fn().mockResolvedValueOnce(sampleServer).mockResolvedValue({
    ...sampleServer, integrations: [], plan: { tier: 'team', used: 150, limit: null },
  });
  await render(<ServerInfoScreen serverInfo={serverInfo} />);
  expect(await screen.findByRole('header', { name: 'build-box' })).toBeTruthy();
  for (const row of [
    'Version, 0.6.0', 'Platform, linux / arm64', 'Up for, 3 h 12 min', 'Model, openai / gpt-4o-mini',
    'Plan, FREE', 'Supervisor, routing', 'Machine Peer, executing', 'Monitor, watching', 'MCP Guy, idle',
    'Slack, ON', 'Telegram, OFF', 'Dashboard, ON', 'Terminal, OFF',
  ]) expect(screen.getByLabelText(row)).toBeTruthy();
  for (const text of ['12 / 100 commands this month', 'github', 'database', 'AGENTS', 'INTEGRATIONS']) {
    expect(screen.getByText(text)).toBeTruthy();
  }
  expect(screen.getByText(sampleServer.serverId).props.selectable).toBe(true);
  expect(serverInfo).toHaveBeenCalledTimes(1);
  await fireEvent.press(screen.getByRole('button', { name: 'REFRESH' }));
  expect(serverInfo).toHaveBeenCalledTimes(2);
  expect(await screen.findByText('Unlimited')).toBeTruthy();
  expect(screen.getByText('TEAM')).toBeTruthy();
  expect(screen.getByText('None')).toBeTruthy();
  expect(screen.queryByText('github')).toBeNull();
});

test('disables refresh during loading and ignores a late reply after a server switch', async () => {
  let finish!: (info: ServerInfo) => void;
  const first = new Promise<ServerInfo>(resolve => { finish = resolve; });
  const serverInfo = jest.fn().mockReturnValueOnce(first).mockResolvedValue({ ...sampleServer, name: 'home-box' });
  await render(<ServerInfoScreen serverInfo={serverInfo} />);
  expect(screen.getByText('LOADING...')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'REFRESH' })).toBeDisabled();
  await act(() => useWorkspaceStore.setState({ activeId: 'home' }));
  expect(await screen.findByText('home-box')).toBeTruthy();
  await act(async () => { finish(sampleServer); });
  expect(screen.queryByText('build-box')).toBeNull();
  expect(screen.getByText('home-box')).toBeTruthy();
});

test('shows the daemon refusal and allows retry', async () => {
  const serverInfo = jest.fn().mockRejectedValueOnce(new ServerInfoRequestError('Unavailable.')).mockResolvedValue(sampleServer);
  await render(<ServerInfoScreen serverInfo={serverInfo} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Unavailable.');
  await fireEvent.press(screen.getByRole('button', { name: 'REFRESH' }));
  expect(await screen.findByText(sampleServer.name)).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('a failed refresh clears stale details and hides internal errors', async () => {
  const serverInfo = jest.fn().mockResolvedValueOnce(sampleServer).mockRejectedValue(new Error('Internal details'));
  await render(<ServerInfoScreen serverInfo={serverInfo} />);
  expect(await screen.findByText(sampleServer.name)).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'REFRESH' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Not connected to the server.');
  expect(screen.queryByText('Internal details')).toBeNull();
  expect(screen.queryByText(sampleServer.serverId)).toBeNull();
});

test('missing action shows the same offline message as Team', async () => {
  await render(<ServerInfoScreen />);
  expect(screen.getByRole('alert')).toHaveTextContent('Not connected to the server.');
});
