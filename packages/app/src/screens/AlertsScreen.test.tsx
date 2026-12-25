import { render, screen } from '@testing-library/react-native';
import { useAlertStore } from '../stores/alertStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import type { AlertItem } from '../lib/alertsProtocol';
import { AlertsScreen, localTime } from './AlertsScreen';

const office = { id: 'office', name: 'Office server', host: 'office.test', port: 8472, deviceId: 'device-1' };

beforeEach(() => {
  useWorkspaceStore.setState({ workspaces: [office], activeId: office.id, loaded: true });
  useAlertStore.setState(useAlertStore.getInitialState());
  useAlertStore.getState().setWorkspace(office.id);
});

test('lists recent alerts newest first with level, source and local time', async () => {
  const older: AlertItem = { id: 'a1', source: 'health', level: 'warning', title: 'Memory high', text: 'Memory at 93%', at: '2026-12-24T09:00:00.000Z' };
  const newer: AlertItem = { id: 'a2', source: 'escalation', level: 'critical', title: 'Escalated to PagerDuty', text: 'gave up', at: '2026-12-24T10:00:00.000Z' };
  useAlertStore.getState().merge(office.id, [older, newer]);
  await render(<AlertsScreen />);
  const rows = screen.getAllByTestId(/^alert-row-/);
  expect(rows.map(row => row.props.accessibilityLabel)).toEqual([
    'CRITICAL ESCALATION: Escalated to PagerDuty',
    'WARNING HEALTH: Memory high',
  ]);
  expect(screen.getByText('Memory at 93%')).toBeTruthy();
  expect(screen.getByText(localTime(newer.at))).toBeTruthy();
});

test('each alert shows an on-device guess, labelled as one, with no action attached', async () => {
  const item: AlertItem = { id: 'g1', source: 'health', level: 'error', title: 'api is down', text: 'connection refused', at: '2026-12-24T09:00:00.000Z' };
  useAlertStore.getState().merge(office.id, [item]);
  await render(<AlertsScreen />);
  const guess = screen.getByTestId('alert-guess-g1');
  expect(guess.props.children).toBe('ON-DEVICE GUESS: CRITICAL - service down: api is down - connection refused');
  expect(guess.props.onPress).toBeUndefined();
  expect(useAlertStore.getState().alerts).toHaveLength(1);
});

test('says so when there are no alerts', async () => {
  await render(<AlertsScreen />);
  expect(screen.getByText('No alerts from this server yet.')).toBeTruthy();
});

test('local time shows the date only when it is not today', () => {
  const now = new Date(2026, 11, 24, 12, 0, 0);
  expect(localTime(new Date(2026, 11, 24, 9, 5, 7).toISOString(), now)).toBe('09:05:07');
  expect(localTime(new Date(2026, 11, 23, 23, 59, 0).toISOString(), now)).toBe('2026-12-23 23:59:00');
  expect(localTime('nonsense', now)).toBe('');
});
