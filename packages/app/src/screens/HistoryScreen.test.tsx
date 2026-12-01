import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { useCommandStore } from '../stores/commandStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { HistoryScreen } from './HistoryScreen';

const office = { id: 'office', name: 'Office server', host: 'office.test', port: 8472, deviceId: 'device-1' };
const home = { id: 'home', name: 'Home server', host: 'home.test', port: 8472, deviceId: 'device-2' };

beforeEach(() => {
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  useCommandStore.getState().setWorkspace(null);
  useCommandStore.getState().clear();
});

function selectOffice() {
  useWorkspaceStore.setState({ workspaces: [office, home], activeId: office.id, loaded: true });
  useCommandStore.getState().setWorkspace(office.id);
  return useCommandStore.getState();
}

test('renders all six marks, colours and accessible status labels with final messages and planned command', async () => {
  const commands = selectOffice();
  commands.addCommand('pending command', 'pending');
  commands.addCommand('streaming command', 'streaming');
  commands.appendOutput('streaming', 'processing');
  commands.addCommand('successful command', 'success');
  commands.setStatus('success', 'success', 'Finished.');
  commands.addCommand('failed command', 'error');
  commands.setStatus('error', 'error', 'Server unavailable.');
  commands.addCommand('waiting command', 'waiting');
  commands.markAwaitingApproval('waiting', {
    approvalId: 'approval-1', message: 'Review requested', reasons: [], command: 'check status',
  });
  commands.addCommand('denied command', 'denied');
  commands.markAwaitingApproval('denied', {
    approvalId: 'approval-2', message: 'Review requested', reasons: [],
  });
  commands.recordApprovalDecision('denied', 'denied');
  commands.setStatus('denied', 'success', 'Denied.');

  await render(<HistoryScreen />);
  for (const [mark, label, color] of [
    ['○', 'Pending', '#555'],
    ['●', 'Streaming', '#888'],
    ['✓', 'Success', '#4eff91'],
    ['✗', 'Error', '#ff4e4e'],
    ['?', 'Waiting for approval', '#ffd24e'],
    ['⊘', 'Denied', '#ff914e'],
  ] as const) {
    const icon = screen.getByLabelText(label);
    expect(icon).toHaveTextContent(mark);
    expect(icon).toHaveStyle({ color, fontFamily: 'SpaceMono' });
  }
  expect(screen.getAllByText('✓')).toHaveLength(1);
  expect(screen.getByText('Denied.')).toBeTruthy();
  expect(screen.getByText('Finished.')).toBeTruthy();
  expect(screen.getByText('Server unavailable.')).toBeTruthy();
  expect(screen.getByText('Will run: check status')).toBeTruthy();
});

test('expands all output lines in order and collapses on a second tap', async () => {
  const commands = selectOffice();
  commands.addCommand('show logs', 'logs');
  const lines = Array.from({ length: 12 }, (_, i) => 'output line ' + i);
  for (const line of lines) commands.appendOutput('logs', line);
  commands.setStatus('logs', 'success');
  await render(<HistoryScreen />);

  const row = () => screen.getByRole('button', { name: /Success, show logs/ });
  expect(row().props.accessibilityState).toEqual({ expanded: false });
  expect(screen.queryAllByText(/^output line /)).toHaveLength(0);
  await fireEvent.press(row());
  expect(row().props.accessibilityState).toEqual({ expanded: true });
  expect(screen.getAllByText(/^output line /).map(node => node.props.children)).toEqual(lines);
  expect(screen.getByText('output line 0')).toHaveStyle({ fontFamily: 'SpaceMono', color: '#777', fontSize: 11 });
  await fireEvent.press(row());
  expect(row().props.accessibilityState).toEqual({ expanded: false });
  expect(screen.queryAllByText(/^output line /)).toHaveLength(0);
});

test('rows without output are not expandable', async () => {
  const commands = selectOffice();
  commands.addCommand('plain command', 'plain');
  await render(<HistoryScreen />);
  expect(screen.getByText('plain command')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /plain command/ })).toBeNull();
  expect(screen.queryByText(/output/i)).toBeNull();
  expect(screen.getByLabelText('Pending')).toBeTruthy();
});

test('CLEAR asks first, cancel preserves entries, and confirmation clears them', async () => {
  const commands = selectOffice();
  commands.addCommand('keep me', 'keep');
  await render(<HistoryScreen />);
  const clear = () => screen.getByRole('button', { name: 'CLEAR' });
  const question = 'Clear history for Office server?';

  await fireEvent.press(clear());
  expect(screen.getByText(question)).toBeTruthy();
  expect(useCommandStore.getState().commands).toHaveLength(1);
  await fireEvent.press(screen.getByRole('button', { name: 'CANCEL' }));
  expect(screen.queryByText(question)).toBeNull();
  expect(screen.getByText('keep me')).toBeTruthy();
  expect(useCommandStore.getState().commands).toHaveLength(1);

  await fireEvent.press(clear());
  await fireEvent.press(clear());
  expect(useCommandStore.getState().commands).toEqual([]);
  expect(screen.queryByText(question)).toBeNull();
  expect(screen.queryByText('keep me')).toBeNull();
  expect(screen.getByText('No commands yet')).toBeTruthy();
  expect(clear()).toBeDisabled();
});

test('shows the selected server and the guide empty state with CLEAR disabled', async () => {
  selectOffice();
  await render(<HistoryScreen />);
  expect(screen.getByRole('header', { name: 'HISTORY' })).toBeTruthy();
  expect(screen.getByText(office.name)).toBeTruthy();
  expect(screen.queryByText(home.name)).toBeNull();
  expect(screen.getByText('No commands yet')).toBeTruthy();
  const clear = screen.getByRole('button', { name: 'CLEAR' });
  expect(clear).toBeDisabled();
  expect(within(clear).getByText('CLEAR')).toHaveStyle({ opacity: 0.4 });
  await fireEvent.press(clear);
  expect(screen.queryByRole('button', { name: 'CANCEL' })).toBeNull();
});

test('without a selected server, points the user to SERVERS', async () => {
  await render(<HistoryScreen />);
  expect(screen.getByText('No server selected')).toBeTruthy();
  expect(screen.getByText('No commands yet')).toBeTruthy();
  expect(screen.getByText('Add or select a server under SERVERS.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'CLEAR' })).toBeDisabled();
});

test('shows newest first, with the guide date and time format, and updates live', async () => {
  const commands = selectOffice();
  commands.addCommand('first command', 'first');
  const first = useCommandStore.getState().commands[0]!;
  await render(<HistoryScreen />);
  expect(screen.getByText(first.timestamp.toLocaleString([], {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  }))).toBeTruthy();
  expect(screen.getByLabelText('Pending')).toBeTruthy();

  await act(() => {
    commands.setStatus('first', 'success', 'Done.');
    commands.addCommand('second command', 'second');
  });
  expect(screen.getAllByText(/command$/).map(node => node.props.children)).toEqual(['second command', 'first command']);
  expect(screen.getByLabelText('Success')).toBeTruthy();
  expect(screen.getByText('Done.')).toBeTruthy();
  expect(screen.getByLabelText('Pending')).toBeTruthy();

  await act(() => commands.appendOutput('second', 'new line'));
  expect(screen.getByRole('button', { name: /Streaming, second command/ }).props.accessibilityState).toEqual({ expanded: false });
});

test('switching servers dismisses the old confirmation and shows only current history', async () => {
  const commands = selectOffice();
  commands.addCommand('office command', 'office-command');
  await render(<HistoryScreen />);
  await fireEvent.press(screen.getByRole('button', { name: 'CLEAR' }));
  expect(screen.getByText('Clear history for Office server?')).toBeTruthy();

  await act(() => useWorkspaceStore.getState().setActive(home.id));
  expect(screen.getByText(home.name)).toBeTruthy();
  expect(screen.queryByText('office command')).toBeNull();
  expect(screen.queryByRole('button', { name: 'CANCEL' })).toBeNull();
  await act(() => {
    commands.setWorkspace(home.id);
    commands.addCommand('home command', 'home-command');
  });
  expect(screen.getByText('home command')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'CANCEL' })).toBeNull();
  expect(screen.getByRole('button', { name: 'CLEAR' })).toBeEnabled();
});
