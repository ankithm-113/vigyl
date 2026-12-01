import { fireEvent, render, screen } from '@testing-library/react-native';
import { useCommandStore } from './stores/commandStore';
import { useConnectionStore } from './stores/connectionStore';
import { useWorkspaceStore } from './stores/workspaceStore';

// App-level wiring: storage bindings, one load, one hook, the four tabs, and
// HomeScreen's actions reaching the hook. Native modules and the connection
// are replaced; the stores and navigation are real.

const mockActions = { send: jest.fn(), approve: jest.fn(), deny: jest.fn() };
const mockUseWebSocket = jest.fn(() => mockActions);

jest.mock('./stores/bindings', () => ({}));
const mockNotifier = { init: jest.fn(async () => true), handle: jest.fn(async () => true) };
jest.mock('./lib/expoNotifications', () => ({ notifier: mockNotifier }));
// Without measurements SafeAreaProvider renders nothing under Jest; the library ships this mock for tests.
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);
jest.mock('./hooks/useWebSocket', () => ({ useWebSocket: () => mockUseWebSocket() }));
jest.mock('expo-splash-screen', () => ({ preventAutoHideAsync: jest.fn(async () => true), hideAsync: jest.fn(async () => true) }));
jest.mock('@expo-google-fonts/space-mono', () => ({ useFonts: () => [true, null], SpaceMono_400Regular: 1, SpaceMono_700Bold: 2 }));
jest.mock('expo-haptics', () => ({ ImpactFeedbackStyle: { Light: 'light' }, impactAsync: jest.fn(async () => undefined) }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const App = (require('../App') as { default: () => React.JSX.Element }).default;

const workspace = { id: 'office', name: 'Office server', host: 'office.local', port: 8472, deviceId: 'device-1' };
let load: jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  useConnectionStore.getState().reset();
  useCommandStore.getState().setWorkspace(null);
  load = jest.fn(async () => {
    useWorkspaceStore.setState({ workspaces: [workspace], activeId: workspace.id, loaded: true });
  });
  useWorkspaceStore.setState({ ...useWorkspaceStore.getInitialState(), load });
});

test('loads saved servers once, mounts one connection, and shows the four tabs', async () => {
  await render(<App />);
  expect(load).toHaveBeenCalledTimes(1);
  expect(mockNotifier.init).toHaveBeenCalledTimes(1);
  expect(mockUseWebSocket).toHaveBeenCalled();
  for (const label of ['CMD', 'AGENTS', 'HISTORY', 'SERVERS']) expect(screen.getByText(label)).toBeTruthy();
  await screen.findByText('Office server');
});

test('HomeScreen actions reach the connection hook', async () => {
  useConnectionStore.getState().setWorkspace(workspace.id);
  const token = useConnectionStore.getState().beginConnection(workspace.id)!;
  useConnectionStore.getState().setStatus(token, 'connected');
  await render(<App />);
  await screen.findByText('Office server');
  await fireEvent.changeText(screen.getByLabelText('Command input'), 'npm test');
  await fireEvent.press(screen.getByLabelText('Send command'));
  expect(mockActions.send).toHaveBeenCalledWith('npm test');
});
