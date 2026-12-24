import { act, fireEvent, render, screen } from '@testing-library/react-native';
import * as SplashScreen from 'expo-splash-screen';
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
// Month 14's widget, status notification and notification actions have their own tests.
jest.mock('./hooks/useDeviceSurfaces', () => ({ useDeviceSurfaces: jest.fn() }));
// Without measurements SafeAreaProvider renders nothing under Jest; the library ships this mock for tests.
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);
jest.mock('./hooks/useWebSocket', () => ({ useWebSocket: () => mockUseWebSocket() }));
jest.mock('expo-splash-screen', () => ({ preventAutoHideAsync: jest.fn(async () => true), hideAsync: jest.fn(async () => true) }));
let mockFonts: [boolean, Error | null] = [true, null];
jest.mock('@expo-google-fonts/space-mono', () => ({ useFonts: () => mockFonts, SpaceMono_400Regular: 1, SpaceMono_700Bold: 2 }));
jest.mock('expo-haptics', () => ({ ImpactFeedbackStyle: { Light: 'light' }, impactAsync: jest.fn(async () => undefined) }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const AppModule = require('../App') as { default: () => React.JSX.Element; FONT_TIMEOUT_MS: number };
const App = AppModule.default;

const workspace = { id: 'office', name: 'Office server', host: 'office.local', port: 8472, deviceId: 'device-1', plaintextConfirmedHost: 'office.local' };
let load: jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  mockFonts = [true, null];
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

describe('font loading never stalls startup', () => {
  test('fonts loaded: the app renders and the splash hides', async () => {
    await render(<App />);
    expect(screen.getByText('CMD')).toBeTruthy();
    expect(SplashScreen.hideAsync).toHaveBeenCalled();
  });

  test('a font error falls back to the system font at once', async () => {
    mockFonts = [false, new Error('font file missing')];
    await render(<App />);
    expect(screen.getByText('CMD')).toBeTruthy();
    expect(SplashScreen.hideAsync).toHaveBeenCalled();
  });

  // Real time, not fake timers: with the whole app mounted, fake timers spin
  // for ever on Node 22 (React Navigation's tab bar keeps scheduling timers),
  // which hung the first v0.3.0 Publish runs on CI. Costs the 3 s deadline.
  test('a font load that never settles renders after the deadline, not before', async () => {
    mockFonts = [false, null];
    const started = Date.now();
    await render(<App />);
    expect(screen.queryByText('CMD')).toBeNull();
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, AppModule.FONT_TIMEOUT_MS - 500)));
    expect(screen.queryByText('CMD')).toBeNull();
    expect(SplashScreen.hideAsync).not.toHaveBeenCalled();
    await screen.findByText('CMD', {}, { timeout: 3000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(AppModule.FONT_TIMEOUT_MS);
    expect(SplashScreen.hideAsync).toHaveBeenCalledTimes(1);
  });

  test('a splash screen that refuses to hide does not break startup', async () => {
    (SplashScreen.hideAsync as jest.Mock).mockRejectedValueOnce(new Error('no splash'));
    await render(<App />);
    expect(screen.getByText('CMD')).toBeTruthy();
  });
});
