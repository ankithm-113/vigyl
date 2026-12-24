import { fireEvent, render, screen } from '@testing-library/react-native';
import { useAlertStore } from '../stores/alertStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import type { AlertItem } from '../lib/alertsProtocol';
import { AlertBanner } from './AlertBanner';

const office = { id: 'office', name: 'Office server', host: 'office.test', port: 8472, deviceId: 'device-1' };
const alert = (id: string, level: AlertItem['level']): AlertItem =>
  ({ id, source: 'log', level, title: 'Log errors: ' + id, text: 'ERROR ' + id, at: '2026-12-24T10:00:00.000Z' });

beforeEach(() => {
  useWorkspaceStore.setState({ workspaces: [office], activeId: office.id, loaded: true });
  useAlertStore.setState(useAlertStore.getInitialState());
  useAlertStore.getState().setWorkspace(office.id);
});

test('an error alert shows the banner, and a tap dismisses it', async () => {
  useAlertStore.getState().add(office.id, alert('api', 'error'));
  await render(<AlertBanner />);
  expect(screen.getByText('Log errors: api')).toBeTruthy();
  expect(screen.getByText('ERROR')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'ERROR alert: Log errors: api. Tap to dismiss.' }));
  expect(screen.queryByTestId('alert-banner')).toBeNull();
  expect(useAlertStore.getState().alerts).toHaveLength(1);
});

test('a critical alert shows the banner too', async () => {
  useAlertStore.getState().add(office.id, alert('db', 'critical'));
  await render(<AlertBanner />);
  expect(screen.getByText('CRITICAL')).toBeTruthy();
});

test('info and warning alerts do not show a banner', async () => {
  useAlertStore.getState().add(office.id, alert('a', 'info'));
  useAlertStore.getState().add(office.id, alert('b', 'warning'));
  await render(<AlertBanner />);
  expect(screen.queryByTestId('alert-banner')).toBeNull();
});

test('a banner from another server is not shown', async () => {
  useAlertStore.getState().add(office.id, alert('api', 'error'));
  useWorkspaceStore.setState({ activeId: 'home' });
  await render(<AlertBanner />);
  expect(screen.queryByTestId('alert-banner')).toBeNull();
});
