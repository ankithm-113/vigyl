import { act, renderHook, waitFor } from '@testing-library/react-native';
import { useCommandStore } from '../stores/commandStore';
import { useConnectionStore } from '../stores/connectionStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useApprovalFocusStore } from '../stores/approvalFocusStore';
import { ACTION_APPROVE, ACTION_DENY, ACTION_REFRESH, STATUS_DATA, approvalData } from '../lib/notificationActions';
import { useDeviceSurfaces } from './useDeviceSurfaces';

// The app-root binding: notification taps reach the router, the router
// reaches the stores and the deny path, and the settings gate the surfaces.

let mockListener: ((response: unknown) => void) | null = null;
// Built inside the factory: jest.mock is hoisted above the test's own consts.
jest.mock('../lib/expoNotifications', () => ({
  registerNotificationCategories: jest.fn(async () => true),
  statusNotifier: { show: jest.fn(async () => undefined), hide: jest.fn(async () => undefined) },
  onNotificationResponse: (listener: (response: unknown) => void) => {
    mockListener = listener;
    return () => { mockListener = null; };
  },
  takeLaunchResponse: jest.fn(async () => null),
}));
const mockStatus = (jest.requireMock('../lib/expoNotifications') as {
  statusNotifier: { show: jest.Mock; hide: jest.Mock };
}).statusNotifier;
const mockStorage = new Map<string, string>();
jest.mock('../lib/secureStore', () => ({
  secureStore: {
    getItemAsync: async (key: string) => mockStorage.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => { mockStorage.set(key, value); },
    deleteItemAsync: async (key: string) => { mockStorage.delete(key); },
  },
}));
const mockRender = jest.fn(async (_snapshot: unknown) => undefined);
jest.mock('../widget/register', () => ({ renderWidgets: (snapshot: unknown) => mockRender(snapshot) }));

const workspace = { id: 'office', name: 'Office server', host: 'example.test', port: 8472, deviceId: 'device-1', plaintextConfirmedHost: 'example.test' };

function tap(action: string, data: unknown, id: string) {
  return { actionIdentifier: action, notification: { date: 1, request: { identifier: id, content: { data } } } };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStorage.clear();
  useWorkspaceStore.setState({ ...useWorkspaceStore.getInitialState(), workspaces: [workspace], activeId: workspace.id, loaded: true });
  useConnectionStore.getState().reset();
  useCommandStore.getState().setWorkspace(null);
  useCommandStore.getState().clear();
  useCommandStore.getState().setWorkspace(workspace.id);
  useSettingsStore.setState({ ...useSettingsStore.getInitialState(), loaded: true });
  useApprovalFocusStore.getState().clear();
  const connection = useConnectionStore.getState();
  connection.setWorkspace(workspace.id);
  connection.setStatus(connection.beginConnection(workspace.id)!, 'connected');
  useCommandStore.getState().addCommand('clean up the build folder', 'request-A');
  useCommandStore.getState().markAwaitingApproval('request-A', {
    approvalId: 'daemon-approval-1', message: 'Delete files', command: 'rm -rf build', reasons: [],
  });
});

test('Approve on phone focuses the approval for the biometric prompt and never calls approve or deny', async () => {
  const actions = { deny: jest.fn(() => true), refreshAlerts: jest.fn(() => true) };
  const hook = await renderHook(() => useDeviceSurfaces(actions));
  await act(async () => { mockListener?.(tap(ACTION_APPROVE, approvalData('daemon-approval-1'), 'n-1')); });
  expect(useApprovalFocusStore.getState()).toMatchObject({ approvalId: 'daemon-approval-1', confirm: true });
  expect(actions.deny).not.toHaveBeenCalled();
  await hook.unmount();
});

test('Deny calls the app deny path with the entry and the daemon approval id', async () => {
  const actions = { deny: jest.fn(() => true), refreshAlerts: jest.fn(() => true) };
  const hook = await renderHook(() => useDeviceSurfaces(actions));
  await act(async () => { mockListener?.(tap(ACTION_DENY, approvalData('daemon-approval-1'), 'n-2')); });
  expect(actions.deny).toHaveBeenCalledWith('request-A', 'daemon-approval-1');
  await hook.unmount();
});

test('Deny while disconnected waits, and goes out once the connection is back', async () => {
  const actions = { deny: jest.fn(() => true), refreshAlerts: jest.fn(() => true) };
  const connection = useConnectionStore.getState();
  const token = connection.connectionId;
  connection.setStatus(token, 'reconnecting');
  const hook = await renderHook(() => useDeviceSurfaces(actions));
  await act(async () => { mockListener?.(tap(ACTION_DENY, approvalData('daemon-approval-1'), 'n-3')); });
  expect(actions.deny).not.toHaveBeenCalled();
  await act(async () => { useConnectionStore.getState().setStatus(token, 'connected'); });
  expect(actions.deny).toHaveBeenCalledTimes(1);
  await hook.unmount();
});

test('refresh status is read-only and the surfaces follow the settings', async () => {
  const actions = { deny: jest.fn(() => true), refreshAlerts: jest.fn(() => true) };
  const hook = await renderHook(() => useDeviceSurfaces(actions));
  expect(mockStatus.show).not.toHaveBeenCalled();
  expect(mockStatus.hide).toHaveBeenCalledTimes(1);

  await act(async () => { await useSettingsStore.getState().set('statusNotification', true); });
  expect(mockStatus.show).toHaveBeenCalled();
  await act(async () => { mockListener?.(tap(ACTION_REFRESH, STATUS_DATA, 'n-4')); });
  expect(actions.refreshAlerts).toHaveBeenCalledTimes(1);
  expect(actions.deny).not.toHaveBeenCalled();

  await act(async () => { await useSettingsStore.getState().set('widgetData', true); });
  await waitFor(() => expect(mockStorage.has('vigyl.widget.v1')).toBe(true));
  const stored = JSON.parse(mockStorage.get('vigyl.widget.v1') ?? '{}') as Record<string, unknown>;
  expect(Object.keys(stored).sort()).toEqual(['busy', 'deploy', 'health', 'lastCheck', 'server', 'v']);
  expect(JSON.stringify(stored)).not.toContain('device-1');
  expect(JSON.stringify(stored)).not.toContain('example.test');
  await hook.unmount();
  expect(mockListener).toBeNull();
});
