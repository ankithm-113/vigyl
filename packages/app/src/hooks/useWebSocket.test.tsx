import { renderHook } from '@testing-library/react-native';
import { sampleServer } from '../lib/serverInfo.fixture';
import type { ConnectionController } from '../lib/connectionController';
import { useWebSocket } from './useWebSocket';

function fakeController(): jest.Mocked<ConnectionController> {
  return {
    send: jest.fn(), approve: jest.fn(), deny: jest.fn(), dispose: jest.fn(),
    metrics: jest.fn(), serverInfo: jest.fn(), oncall: jest.fn(), addShift: jest.fn(), removeShift: jest.fn(),
    team: { team: jest.fn(), invite: jest.fn(), removeMember: jest.fn() },
    billing: { billing: jest.fn() }, refreshAlerts: jest.fn(() => true),
    features: jest.fn(() => []), fullLogs: jest.fn(), incidents: jest.fn(), incidentTimeline: jest.fn(), inbox: jest.fn(), readOnly: jest.fn(), diagnoseImage: jest.fn(), autonomy: jest.fn(),
  } as jest.Mocked<ConnectionController>;
}

test('creates one controller per mount, keeps it across renders, and disposes it on unmount', async () => {
  const controller = fakeController();
  const factory = jest.fn(() => controller);
  const { rerender, unmount, result } = await renderHook(() => useWebSocket(factory));
  const first = result.current;
  await rerender({});
  await rerender({});
  expect(factory).toHaveBeenCalledTimes(1);
  expect(result.current).toBe(first);
  await unmount();
  expect(controller.dispose).toHaveBeenCalledTimes(1);
});

test('the actions forward to the controller with the ids HomeScreen gives', async () => {
  const controller = fakeController();
  const { result } = await renderHook(() => useWebSocket(() => controller));
  result.current.send('npm test');
  result.current.approve('entry-1', 'approval-1');
  result.current.deny('entry-2', 'approval-2');
  // Part 2: low-bandwidth mode (off by default) is read at send time.
  expect(controller.send).toHaveBeenCalledWith('npm test', { lowBandwidth: false });
  expect(controller.approve).toHaveBeenCalledWith('entry-1', 'approval-1');
  expect(controller.deny).toHaveBeenCalledWith('entry-2', 'approval-2');
});

test('a step-up code is forwarded once with the approve, and only when the card gave one', async () => {
  const controller = fakeController();
  const { result } = await renderHook(() => useWebSocket(() => controller));
  result.current.approve('entry-1', 'approval-1', { totp: '246810' });
  result.current.approve('entry-2', 'approval-2');
  expect(controller.approve).toHaveBeenNthCalledWith(1, 'entry-1', 'approval-1', { totp: '246810' });
  // No evidence argument at all: an older card path is unchanged.
  expect(controller.approve.mock.calls[1]).toEqual(['entry-2', 'approval-2']);
});

test('autonomy and image diagnosis forward to the live controller only', async () => {
  const controller = fakeController();
  controller.autonomy.mockResolvedValue(null);
  controller.diagnoseImage.mockResolvedValue('Looks like a 502 from the proxy.');
  const { result, unmount } = await renderHook(() => useWebSocket(() => controller));
  const { autonomy, diagnoseImage } = result.current;
  await expect(autonomy('2.0.0')).resolves.toBeNull();
  await expect(diagnoseImage('note', 'image/png', 'iVBORw0KGgoAAAA')).resolves.toBe('Looks like a 502 from the proxy.');
  expect(controller.autonomy).toHaveBeenCalledWith('2.0.0');
  await unmount();
  await expect(autonomy('2.0.0')).rejects.toThrow('Not connected');
  await expect(diagnoseImage('note', 'image/png', 'iVBORw0KGgoAAAA')).rejects.toThrow('Not connected');
});

test('a refusal while disconnected never throws into the UI', async () => {
  const controller = fakeController();
  controller.send.mockImplementation(() => { throw new Error('Not connected'); });
  controller.approve.mockImplementation(() => { throw new Error('Not connected'); });
  const { result } = await renderHook(() => useWebSocket(() => controller));
  expect(() => result.current.send('npm test')).not.toThrow();
  expect(() => result.current.approve('entry-1', 'approval-1')).not.toThrow();
});

test('the actions report whether the controller accepted them', async () => {
  const controller = fakeController();
  controller.send.mockReturnValue('request-1');
  controller.approve.mockReturnValue('request-2');
  const { result } = await renderHook(() => useWebSocket(() => controller));
  expect(result.current.send('npm test')).toBe(true);
  expect(result.current.approve('entry-1', 'approval-1')).toBe(true);
  controller.send.mockImplementation(() => { throw new Error('Not connected'); });
  controller.deny.mockImplementation(() => { throw new Error('Not connected'); });
  expect(result.current.send('npm test')).toBe(false);
  expect(result.current.deny('entry-1', 'approval-1')).toBe(false);
});

test('metrics forwards only to the live controller', async () => {
  const controller = fakeController();
  controller.metrics.mockResolvedValue('not_configured');
  const { result, unmount } = await renderHook(() => useWebSocket(() => controller));
  const { metrics } = result.current;
  await expect(metrics()).resolves.toBe('not_configured');
  await unmount();
  await expect(metrics()).rejects.toThrow('Not connected');
  expect(controller.metrics).toHaveBeenCalledTimes(1);
});

test('server info follows the live controller and rejects after disposal', async () => {
  const controller = fakeController();
  controller.serverInfo.mockResolvedValue(sampleServer);
  const { result, unmount } = await renderHook(() => useWebSocket(() => controller));
  const { serverInfo } = result.current;
  await expect(serverInfo()).resolves.toBe(sampleServer);
  await unmount();
  await expect(serverInfo()).rejects.toThrow('Not connected');
  expect(controller.serverInfo).toHaveBeenCalledTimes(1);
});

test('on-call methods forward the selected device and shift and reject after disposal', async () => {
  const controller = fakeController();
  const { result, unmount } = await renderHook(() => useWebSocket(() => controller));
  const { oncall, addShift, removeShift } = result.current;
  const snapshot = { status: 'oncall' as const, current: null, upcoming: [], isAdmin: true, members: [] };
  controller.oncall.mockResolvedValue(snapshot);
  controller.addShift.mockResolvedValue(snapshot);
  controller.removeShift.mockResolvedValue(snapshot);
  const device = 'a'.repeat(24);
  const id = 'sh_' + 'b'.repeat(12);
  const start = '2027-01-01T00:00:00Z';
  const end = '2027-01-02T00:00:00Z';
  await expect(oncall()).resolves.toBe(snapshot);
  await expect(addShift(device, start, end)).resolves.toBe(snapshot);
  await expect(removeShift(id)).resolves.toBe(snapshot);
  expect(controller.addShift).toHaveBeenCalledWith(device, start, end);
  expect(controller.removeShift).toHaveBeenCalledWith(id);
  await unmount();
  await expect(oncall()).rejects.toThrow('Not connected');
  await expect(addShift(device, start, end)).rejects.toThrow('Not connected');
  await expect(removeShift(id)).rejects.toThrow('Not connected');
});

test('team actions go to the live controller, and reject once it is gone', async () => {
  const controller = fakeController();
  const snapshot = { seats: { used: 1, limit: 1 }, members: [], pendingInvites: [], isAdmin: true };
  (controller.team.team as jest.Mock).mockResolvedValue(snapshot);
  const { result, unmount } = await renderHook(() => useWebSocket(() => controller));
  const team = result.current.team;
  await expect(team.team()).resolves.toBe(snapshot);
  await unmount();
  await expect(team.team()).rejects.toThrow('Not connected');
  await expect(team.invite()).rejects.toThrow('Not connected');
  await expect(team.removeMember('a'.repeat(24))).rejects.toThrow('Not connected');
});
