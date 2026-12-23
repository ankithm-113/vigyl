import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AppState, type AppStateStatus } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import type { MetricsResult, MetricsSnapshot } from '../lib/metricsProtocol';
import { PipelineScreen } from '../screens/PipelineScreen';
import { useConnectionStore } from '../stores/connectionStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { MetricsWidget } from './MetricsWidget';

jest.mock('@react-navigation/native', () => ({ useIsFocused: jest.fn() }));

const focused = jest.mocked(useIsFocused);
const snapshot: MetricsSnapshot = {
  status: 'metrics', source: 'datadog', cached: true, windowMinutes: 15,
  fetchedAt: new Date(2026, 11, 24, 7, 5).toISOString(),
  metrics: [
    { name: 'CPU', value: 13.2, unit: '%', status: 'ok' },
    { name: 'Load', value: 5, unit: '', status: 'warn' },
    { name: 'Memory', value: 0, unit: '%', status: 'critical' },
    { name: 'Latency', value: null, unit: 'ms', status: 'unknown' },
  ],
};

const initialState = AppState.currentState;
const remove = jest.fn();
let change: (state: AppStateStatus) => void;
let tick: () => void;
const timer = 123 as unknown as ReturnType<typeof setInterval>;

beforeEach(() => {
  jest.clearAllMocks();
  focused.mockReturnValue(true);
  AppState.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockImplementation((event, listener) => {
    expect(event).toBe('change');
    change = listener as typeof change;
    return { remove };
  });
  // Capture only intervals. React and the test renderer keep their real clocks.
  jest.spyOn(global, 'setInterval').mockImplementation((callback, delay) => {
    expect(delay).toBe(60_000);
    tick = callback;
    return timer;
  });
  jest.spyOn(global, 'clearInterval').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  AppState.currentState = initialState;
});

test('renders values with units, status text and colors, and local fetch time even when cached', async () => {
  const metrics = jest.fn().mockResolvedValueOnce(snapshot).mockResolvedValue({
    ...snapshot, cached: false, fetchedAt: new Date(2026, 11, 24, 19, 8).toISOString(),
  });
  await render(<MetricsWidget metrics={metrics} />);
  for (const text of ['METRICS', 'CPU', '13.2%', 'Load', '5', 'Memory', '0%', 'Latency', '—', 'updated 07:05']) {
    expect(screen.getByText(text)).toBeTruthy();
  }
  for (const [status, color] of Object.entries({ OK: '#4eff91', WARN: '#ffd24e', CRITICAL: '#ff4e4e', UNKNOWN: '#999' })) {
    expect(screen.getByText(status)).toHaveStyle({ color });
  }
  await fireEvent.press(screen.getByText('CPU'));
  expect(metrics).toHaveBeenCalledTimes(2);
  expect(screen.getByText('updated 19:08')).toBeTruthy();
});

test('unavailable and rejected requests allow retry without displaying raw errors', async () => {
  const metrics = jest.fn().mockResolvedValueOnce('unavailable')
    .mockRejectedValueOnce(new Error('internal details')).mockResolvedValue(snapshot);
  await render(<MetricsWidget metrics={metrics} />);
  expect(screen.getByText('Metrics unavailable')).toBeTruthy();
  await fireEvent.press(screen.getByText('RETRY'));
  expect(screen.queryByText('internal details')).toBeNull();
  await fireEvent.press(screen.getByText('RETRY'));
  expect(screen.getByText('13.2%')).toBeTruthy();
  expect(screen.queryByText('Metrics unavailable')).toBeNull();
});

test('polls on focus and each minute, stopping on background, blur and unmount', async () => {
  focused.mockReturnValue(false);
  const metrics = jest.fn().mockResolvedValue(snapshot);
  const { rerender, unmount } = await render(<MetricsWidget metrics={metrics} />);
  expect(metrics).not.toHaveBeenCalled();
  expect(setInterval).not.toHaveBeenCalled();
  focused.mockReturnValue(true);
  await rerender(<MetricsWidget metrics={metrics} />);
  expect(metrics).toHaveBeenCalledTimes(1);
  await act(() => tick());
  expect(metrics).toHaveBeenCalledTimes(2);
  await act(() => change('background'));
  expect(clearInterval).toHaveBeenCalledWith(timer);
  await act(() => tick());
  await fireEvent.press(screen.getByText('REFRESH'));
  expect(metrics).toHaveBeenCalledTimes(2);
  await act(() => change('active'));
  await act(() => change('active'));
  expect(metrics).toHaveBeenCalledTimes(3);
  focused.mockReturnValue(false);
  await rerender(<MetricsWidget metrics={metrics} />);
  expect(clearInterval).toHaveBeenCalledTimes(2);
  expect(remove).toHaveBeenCalledTimes(1);
  await act(() => tick());
  expect(metrics).toHaveBeenCalledTimes(3);
  focused.mockReturnValue(true);
  await rerender(<MetricsWidget metrics={metrics} />);
  expect(metrics).toHaveBeenCalledTimes(4);
  await unmount();
  expect(clearInterval).toHaveBeenCalledTimes(3);
  expect(remove).toHaveBeenCalledTimes(2);
  await act(() => tick());
  expect(metrics).toHaveBeenCalledTimes(4);
});

test('waits for an active app and never overlaps a tick, tap or refocus with an outstanding request', async () => {
  AppState.currentState = 'background';
  let finish!: (value: MetricsResult) => void;
  const metrics = jest.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue(snapshot);
  const { rerender } = await render(<MetricsWidget metrics={metrics} />);
  expect(metrics).not.toHaveBeenCalled();
  expect(setInterval).not.toHaveBeenCalled();
  AppState.currentState = 'active';
  await act(() => change('active'));
  expect(screen.getByRole('button')).toBeDisabled();
  await fireEvent.press(screen.getByText('METRICS'));
  await act(() => { tick(); });
  focused.mockReturnValue(false);
  await rerender(<MetricsWidget metrics={metrics} />);
  focused.mockReturnValue(true);
  await rerender(<MetricsWidget metrics={metrics} />);
  expect(metrics).toHaveBeenCalledTimes(1);
  await act(() => finish(snapshot));
  await act(() => tick());
  expect(metrics).toHaveBeenCalledTimes(2);
});

function connect(id: string) {
  const connection = useConnectionStore.getState();
  useWorkspaceStore.setState({
    workspaces: [{ id, name: id, host: id, port: 8472, deviceId: 'phone' }], activeId: id, loaded: true,
  });
  connection.setWorkspace(id);
  const token = connection.beginConnection(id)!;
  connection.setStatus(token, 'connected');
  return token;
}

test('Pipeline hides unconfigured metrics across focus changes and probes again on reconnect or switch', async () => {
  const token = connect('office');
  const metrics = jest.fn().mockResolvedValueOnce('not_configured').mockResolvedValueOnce('not_configured')
    .mockResolvedValue(snapshot);
  const { rerender } = await render(<PipelineScreen metrics={metrics} />);
  expect(screen.queryByText('METRICS')).toBeNull();
  expect(clearInterval).toHaveBeenCalledWith(timer);
  focused.mockReturnValue(false);
  await rerender(<PipelineScreen metrics={metrics} />);
  focused.mockReturnValue(true);
  await rerender(<PipelineScreen metrics={metrics} />);
  expect(metrics).toHaveBeenCalledTimes(1);
  await act(() => useConnectionStore.getState().setStatus(token, 'reconnecting'));
  expect(metrics).toHaveBeenCalledTimes(1);
  await act(() => useConnectionStore.getState().setStatus(token, 'connected'));
  expect(metrics).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('METRICS')).toBeNull();
  await act(() => { connect('home'); });
  expect(screen.getByText('13.2%')).toBeTruthy();
  expect(metrics).toHaveBeenCalledTimes(3);
});

test('a late refusal from a previous workspace cannot hide the current snapshot', async () => {
  connect('office');
  let finish!: (result: MetricsResult) => void;
  const metrics = jest.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue(snapshot);
  await render(<PipelineScreen metrics={metrics} />);
  await act(() => { connect('home'); });
  await act(() => finish('not_configured'));
  expect(screen.getByText('13.2%')).toBeTruthy();
});
