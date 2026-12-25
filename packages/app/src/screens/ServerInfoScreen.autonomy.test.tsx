import { render, screen } from '@testing-library/react-native';
import { sampleServer } from '../lib/serverInfo.fixture';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { ServerInfoScreen } from './ServerInfoScreen';

// Part 3 (168): the autonomy levels on the server screen, read-only.

beforeEach(() => {
  useWorkspaceStore.setState({ ...useWorkspaceStore.getInitialState(), activeId: 'office' });
});

test('shows the default level and each listed level, read-only', async () => {
  const serverInfo = jest.fn().mockResolvedValue({ ...sampleServer, version: '2.0.0' });
  const autonomy = jest.fn().mockResolvedValue({
    defaultLevel: 'L1 suggest',
    entries: [{ service: 'api', action: 'restart_stateless', level: 'L2', name: 'act on safe things', via: 'manual' }],
    pending: 1,
    invalid: false,
  });
  await render(<ServerInfoScreen serverInfo={serverInfo} autonomy={autonomy} />);
  expect(await screen.findByLabelText('api / restart_stateless, L2 act on safe things')).toBeTruthy();
  expect(screen.getByLabelText('Everything else, L1 suggest')).toBeTruthy();
  expect(screen.getByText('1 raise waits for an admin.')).toBeTruthy();
  expect(screen.getByText(/Read-only/)).toBeTruthy();
  expect(autonomy).toHaveBeenCalledWith('2.0.0');
  // Nothing on the card can change a level.
  expect(screen.getAllByRole('button').map(b => b.props.accessibilityLabel ?? '')).toEqual(['']);
});

test('an older daemon: the rest of the screen is unchanged and the card says why', async () => {
  const serverInfo = jest.fn().mockResolvedValue(sampleServer);
  const autonomy = jest.fn().mockResolvedValue(null);
  await render(<ServerInfoScreen serverInfo={serverInfo} autonomy={autonomy} />);
  expect(await screen.findByText('This server version does not report autonomy levels.')).toBeTruthy();
  expect(screen.getByLabelText('Version, 0.6.0')).toBeTruthy();
  expect(screen.getByText('INTEGRATIONS')).toBeTruthy();
});

test('a refused or unreadable /autonomy leaves the server details on screen', async () => {
  const serverInfo = jest.fn().mockResolvedValue({ ...sampleServer, version: '2.0.0' });
  const autonomy = jest.fn().mockRejectedValue(new Error('A command is already running.'));
  await render(<ServerInfoScreen serverInfo={serverInfo} autonomy={autonomy} />);
  expect(await screen.findByText('Autonomy levels are unavailable right now.')).toBeTruthy();
  expect(screen.getByRole('header', { name: 'build-box' })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('an app build without the autonomy action shows no card at all', async () => {
  const serverInfo = jest.fn().mockResolvedValue(sampleServer);
  await render(<ServerInfoScreen serverInfo={serverInfo} />);
  expect(await screen.findByRole('header', { name: 'build-box' })).toBeTruthy();
  expect(screen.queryByText('AUTONOMY')).toBeNull();
});
