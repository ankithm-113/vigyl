import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { HomeScreen, type HomeActions } from './HomeScreen';
import { OutputStream } from '../components/OutputStream';
import { useCommandStore } from '../stores/commandStore';
import { type ConnectionStatus, useConnectionStore } from '../stores/connectionStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { offlineQueue, useQueueStore } from '../stores/queueStore';

jest.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: jest.fn().mockResolvedValue(undefined),
}));

const workspace = { id: 'office', name: 'Office server', host: 'example.test', port: 8472, deviceId: 'device-1', plaintextConfirmedHost: 'example.test' };

function actions(): HomeActions & { send: jest.Mock } {
  return {
    send: jest.fn(),
    approve: jest.fn(),
    deny: jest.fn(),
    queue: (workspaceId, text) => {
      const result = offlineQueue.enqueue(workspaceId, text);
      useQueueStore.getState().setNotice(result.ok ? null : result.message);
      return result.ok ? { ok: true } : { ok: false, message: result.message };
    },
  };
}

function select(status: ConnectionStatus) {
  useWorkspaceStore.setState({ ...useWorkspaceStore.getInitialState(), workspaces: [workspace], activeId: workspace.id, loaded: true });
  useCommandStore.getState().setWorkspace(null);
  useCommandStore.getState().setWorkspace(workspace.id);
  const connection = useConnectionStore.getState();
  connection.reset();
  connection.setWorkspace(workspace.id);
  connection.setStatus(connection.beginConnection(workspace.id)!, status);
}

beforeEach(() => {
  offlineQueue.clear('office');
  useQueueStore.setState({ notice: null, stale: null });
});

test('offline, a typed command is queued with a PENDING chip instead of sent', async () => {
  select('reconnecting');
  const a = actions();
  await render(<HomeScreen actions={a} />);
  const input = screen.getByLabelText('Command input');
  expect(input).toHaveProp('editable', true);
  await fireEvent.changeText(input, 'run the tests');
  await fireEvent.press(screen.getByRole('button', { name: 'Send command' }));
  expect(a.send).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Pending')).toBeTruthy();
  expect(screen.getByText('run the tests')).toBeTruthy();
  expect(screen.getByLabelText('Command input')).toHaveProp('value', '');
  await fireEvent.press(screen.getByLabelText('Remove queued command: run the tests'));
  expect(screen.queryByLabelText('Pending')).toBeNull();
});

test('offline, an approval cannot be queued: the text stays and the reason shows', async () => {
  select('reconnecting');
  await render(<HomeScreen actions={actions()} />);
  await fireEvent.changeText(screen.getByLabelText('Command input'), '/incident approve upd-1');
  await fireEvent.press(screen.getByRole('button', { name: 'Send command' }));
  expect(screen.getByTestId('queue-notice')).toHaveTextContent(/Approvals cannot be queued/);
  expect(screen.getByLabelText('Command input')).toHaveProp('value', '/incident approve upd-1');
  expect(offlineQueue.items('office')).toEqual([]);
});

test('an unauthorized device never queues', async () => {
  select('unauthorized');
  await render(<HomeScreen actions={actions()} />);
  expect(screen.getByRole('button', { name: 'Send command' })).toBeDisabled();
});

test('the "still send?" question answers the queue', async () => {
  select('reconnecting');
  await render(<HomeScreen actions={actions()} />);
  const item = { id: 'q-old', workspaceId: 'office', text: 'restart nginx', queuedAt: 0 };
  let answer: Promise<boolean> | undefined;
  await act(async () => { answer = useQueueStore.getState().ask(item, 45 * 60_000); });
  expect(screen.getByText('Still send this?')).toBeTruthy();
  expect(screen.getByText(/45 min ago/)).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'DROP IT' }));
  await expect(answer).resolves.toBe(false);
  expect(screen.queryByText('Still send this?')).toBeNull();
});

test('a summarized result offers the full log, which is fetched on request only', async () => {
  select('connected');
  const commands = useCommandStore.getState();
  commands.addCommand('build', 'r1');
  commands.setStatus('r1', 'success', 'Done', 'first' + String.fromCharCode(10) + 'last');
  commands.markSummarized('r1', { totalLines: 300, omittedLines: 290 });
  const onFullLog = jest.fn(async () => true);
  await render(<OutputStream entry={useCommandStore.getState().commands[0]!} onFullLog={onFullLog} />);
  expect(screen.getByText(/290 of 300 lines left out/)).toBeTruthy();
  expect(onFullLog).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByLabelText('Load the full log'));
  expect(onFullLog).toHaveBeenCalledWith('r1');
});
