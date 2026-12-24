import { fireEvent, render, screen } from '@testing-library/react-native';
import { IncidentModeScreen } from './IncidentModeScreen';
import { IncidentBanner } from '../components/IncidentBanner';
import { useCommandStore } from '../stores/commandStore';
import { useConnectionStore } from '../stores/connectionStore';
import { useIncidentStore } from '../stores/incidentStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import type { IncidentSummary, TimelineItem } from '../lib/incidentMode';

const workspace = { id: 'office', name: 'Office server', host: 'example.test', port: 8472, deviceId: 'device-1' };
const incident: IncidentSummary = {
  id: 'inc-20261224-3fa2c1', severity: 'SEV1', status: 'investigating', startedAt: '2026-12-24 10:05', service: 'checkout', title: 'Checkout returns 502',
};

function setUp(connected = true) {
  useWorkspaceStore.setState({ ...useWorkspaceStore.getInitialState(), workspaces: [workspace], activeId: 'office', loaded: true });
  const connection = useConnectionStore.getState();
  connection.reset();
  connection.setWorkspace('office');
  const token = connection.beginConnection('office')!;
  connection.setStatus(token, connected ? 'connected' : 'reconnecting');
  const commands = useCommandStore.getState();
  commands.setWorkspace(null);
  commands.setWorkspace('office');
  useIncidentStore.setState(useIncidentStore.getInitialState());
  useIncidentStore.getState().setWorkspace('office');
  useIncidentStore.getState().setIncidents('office', [incident]);
}

function timeline(count: number): TimelineItem[] {
  return Array.from({ length: count }, (_, i) => ({
    at: '2026-12-24 10:' + String(10 + i).padStart(2, '0') + ':00', source: 'incident', kind: 'note', text: 'step ' + i,
  }));
}

function approvals() {
  const commands = useCommandStore.getState();
  commands.addCommand('restart checkout', 'r1');
  commands.markAwaitingApproval('r1', { approvalId: 'ap-1', message: 'Restart', reasons: ['x'], command: 'systemctl restart checkout' });
  commands.addCommand('roll back', 'r2');
  commands.markAwaitingApproval('r2', { approvalId: 'ap-2', message: 'Roll back', reasons: ['x'], command: 'kubectl rollout undo deployment/checkout' });
}

test('shows status, the latest 10 timeline entries and the last actions', async () => {
  setUp();
  useIncidentStore.getState().setTimeline('office', incident.id, timeline(14));
  useCommandStore.getState().addCommand('show logs for checkout', 'r9');
  const incidentTimeline = jest.fn(async () => timeline(14));
  await render(<IncidentModeScreen actions={{ deny: jest.fn(), incidentTimeline }} onApprove={jest.fn()} onExit={jest.fn()} />);
  expect(screen.getByText('INCIDENT MODE')).toBeTruthy();
  expect(screen.getByText('SEV1 · INVESTIGATING')).toBeTruthy();
  expect(screen.getByText('Checkout returns 502')).toBeTruthy();
  expect(screen.getByText('step 13')).toBeTruthy();
  expect(screen.getByText('step 4')).toBeTruthy();
  expect(screen.queryByText('step 3')).toBeNull();
  expect(screen.getByText('show logs for checkout')).toBeTruthy();
  expect(incidentTimeline).toHaveBeenCalledWith(incident.id);
});

test('Approve and Rollback go through the normal approval path; Deny goes through the deny path', async () => {
  setUp();
  approvals();
  const deny = jest.fn(() => true);
  const onApprove = jest.fn();
  await render(<IncidentModeScreen actions={{ deny }} onApprove={onApprove} onExit={jest.fn()} />);
  await fireEvent.press(screen.getByTestId('incident-approve'));
  expect(onApprove).toHaveBeenLastCalledWith('ap-1');
  await fireEvent.press(screen.getByTestId('incident-rollback'));
  expect(onApprove).toHaveBeenLastCalledWith('ap-2');
  // Nothing was decided by the screen itself.
  expect(useCommandStore.getState().commands.every(c => c.approval?.decision === undefined)).toBe(true);
  await fireEvent.press(screen.getByLabelText('Deny rollback: kubectl rollout undo deployment/checkout'));
  expect(deny).toHaveBeenCalledWith('r2', 'ap-2');
  await fireEvent.press(screen.getByLabelText('Deny: systemctl restart checkout'));
  expect(deny).toHaveBeenCalledWith('r1', 'ap-1');
});

test('offline, the big buttons are off', async () => {
  setUp(false);
  approvals();
  const onApprove = jest.fn();
  await render(<IncidentModeScreen actions={{ deny: jest.fn() }} onApprove={onApprove} onExit={jest.fn()} />);
  expect(screen.getByTestId('incident-approve')).toBeDisabled();
  expect(screen.getByText(/Not connected/)).toBeTruthy();
  await fireEvent.press(screen.getByTestId('incident-approve'));
  expect(onApprove).not.toHaveBeenCalled();
});

test('exit leaves incident mode; with no open incident it says so', async () => {
  setUp();
  const onExit = jest.fn();
  await render(<IncidentModeScreen actions={{ deny: jest.fn() }} onApprove={jest.fn()} onExit={onExit} />);
  await fireEvent.press(screen.getByLabelText('Exit incident mode'));
  expect(onExit).toHaveBeenCalledTimes(1);
  useIncidentStore.getState().setIncidents('office', []);
  await render(<IncidentModeScreen actions={{ deny: jest.fn() }} onApprove={jest.fn()} onExit={onExit} />);
  expect(screen.getByText('No open incident.')).toBeTruthy();
});

test('the banner shows the open incident of the active server and enters incident mode', async () => {
  setUp();
  const onOpen = jest.fn();
  await render(<IncidentBanner onOpen={onOpen} />);
  expect(screen.getByText('SEV1 INCIDENT · INVESTIGATING')).toBeTruthy();
  await fireEvent.press(screen.getByTestId('incident-banner'));
  expect(onOpen).toHaveBeenCalledTimes(1);
  useIncidentStore.getState().setWorkspace('home');
  await render(<IncidentBanner onOpen={onOpen} />);
  expect(screen.queryByTestId('incident-banner')).toBeNull();
});
