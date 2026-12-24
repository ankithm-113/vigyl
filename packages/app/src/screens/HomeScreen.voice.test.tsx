import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { useCommandStore } from '../stores/commandStore';
import { useConnectionStore } from '../stores/connectionStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useApprovalFocusStore } from '../stores/approvalFocusStore';
import type { SpeechApi, SpeechPermission } from '../lib/voice';
import { HomeScreen } from './HomeScreen';

// Month 14: push-to-talk on the real HomeScreen, and the notification's
// "Approve on phone" reaching the real HITLModal. The speech module and the
// biometric prompt are fakes; the stores and components are real.

jest.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: jest.fn().mockResolvedValue(undefined),
}));

const mockConfirm = jest.fn();
jest.mock('../hooks/useBiometric', () => ({
  requireBiometric: (prompt: string) => mockConfirm(prompt),
}));

type Listener = (event?: unknown) => void;

function fakeSpeech(permission: SpeechPermission = { granted: true, canAskAgain: true }) {
  const listeners = new Map<string, Set<Listener>>();
  const calls: string[] = [];
  const api: SpeechApi = {
    isRecognitionAvailable: () => true,
    supportsOnDeviceRecognition: () => true,
    getPermissionsAsync: async () => { calls.push('get'); return permission; },
    requestPermissionsAsync: async () => { calls.push('request'); return { granted: true, canAskAgain: true }; },
    start: (options) => { calls.push('start:' + String(options.requiresOnDeviceRecognition)); },
    stop: () => { calls.push('stop'); },
    abort: () => { calls.push('abort'); },
    addListener: ((event: string, listener: Listener) => {
      const set = listeners.get(event) ?? new Set<Listener>();
      set.add(listener);
      listeners.set(event, set);
      return { remove: () => set.delete(listener) };
    }) as SpeechApi['addListener'],
  };
  const emit = (event: string, payload?: unknown) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
  };
  return { api, calls, emit };
}

const workspace = { id: 'office', name: 'Office server', host: 'example.test', port: 8472, deviceId: 'device-1', plaintextConfirmedHost: 'example.test' };
const actions = { send: jest.fn(() => true), approve: jest.fn(() => true), deny: jest.fn(() => true) };

beforeEach(() => {
  jest.clearAllMocks();
  mockConfirm.mockResolvedValue({ ok: true, method: 'device' });
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  useConnectionStore.getState().reset();
  useCommandStore.getState().setWorkspace(null);
  useCommandStore.getState().clear();
  useSettingsStore.setState(useSettingsStore.getInitialState());
  useApprovalFocusStore.getState().clear();

  useWorkspaceStore.setState({ workspaces: [workspace], activeId: workspace.id, loaded: true });
  useCommandStore.getState().setWorkspace(workspace.id);
  const connection = useConnectionStore.getState();
  connection.setWorkspace(workspace.id);
  connection.setStatus(connection.beginConnection(workspace.id)!, 'connected');
});

function awaitApproval(requestId: string, approvalId: string) {
  const store = useCommandStore.getState();
  store.addCommand('clean up the build folder', requestId);
  store.markAwaitingApproval(requestId, {
    approvalId,
    message: 'This command will delete files.',
    command: 'rm -rf build',
    reasons: ['matches rule: rm -rf'],
    expiresAt: Date.now() + 5 * 60_000,
  });
}

async function speak(fake: ReturnType<typeof fakeSpeech>, text: string) {
  await fireEvent(screen.getByLabelText('Hold to talk'), 'pressIn');
  await waitFor(() => expect(fake.calls).toContain('start:true'));
  await fireEvent(screen.getByLabelText('Stop listening'), 'pressOut');
  await act(async () => {
    fake.emit('result', { isFinal: true, results: [{ transcript: text }] });
    fake.emit('end');
  });
}

test('the transcript fills the command box and is never sent until send is tapped', async () => {
  const fake = fakeSpeech();
  await render(<HomeScreen actions={actions} speech={() => fake.api} />);
  await speak(fake, 'restart the web server');

  expect(screen.getByLabelText('Command input').props.value).toBe('restart the web server');
  expect(actions.send).not.toHaveBeenCalled();

  // Editable before sending.
  await fireEvent.changeText(screen.getByLabelText('Command input'), 'restart the api server');
  expect(actions.send).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByLabelText('Send command'));
  expect(actions.send).toHaveBeenCalledTimes(1);
  expect(actions.send).toHaveBeenCalledWith('restart the api server');
});

test('a final result after release still only fills the box', async () => {
  const fake = fakeSpeech();
  await render(<HomeScreen actions={actions} speech={() => fake.api} />);
  await speak(fake, 'deploy production');
  await act(async () => {
    fake.emit('result', { isFinal: true, results: [{ transcript: 'late text' }] });
  });
  expect(screen.getByLabelText('Command input').props.value).toBe('deploy production');
  expect(actions.send).not.toHaveBeenCalled();
});

test('first use explains the microphone before Android asks; Not now asks nothing', async () => {
  const fake = fakeSpeech({ granted: false, canAskAgain: true });
  await render(<HomeScreen actions={actions} speech={() => fake.api} />);
  await fireEvent(screen.getByLabelText('Hold to talk'), 'pressIn');
  await screen.findByText('USE THE MICROPHONE?');
  expect(screen.getByText(/No audio is stored or sent/)).toBeTruthy();
  expect(fake.calls).toEqual(['get']);

  await fireEvent.press(screen.getByLabelText('Not now'));
  expect(screen.queryByText('USE THE MICROPHONE?')).toBeNull();
  expect(fake.calls).toEqual(['get']);

  await fireEvent(screen.getByLabelText('Hold to talk'), 'pressIn');
  await screen.findByText('USE THE MICROPHONE?');
  await fireEvent.press(screen.getByLabelText('Continue'));
  await waitFor(() => expect(fake.calls).toEqual(['get', 'get', 'request', 'start:true']));
});

test('a phone without on-device recognition says so and records nothing', async () => {
  const fake = fakeSpeech();
  fake.api.supportsOnDeviceRecognition = () => false;
  await render(<HomeScreen actions={actions} speech={() => fake.api} />);
  await fireEvent(screen.getByLabelText('Hold to talk'), 'pressIn');
  expect(await screen.findByTestId('voice-message')).toHaveTextContent(/on-device speech recognition/);
  expect(fake.calls).toEqual([]);
});

test('voice off in settings: no mic button', async () => {
  useSettingsStore.setState({ voice: false });
  await render(<HomeScreen actions={actions} />);
  expect(screen.queryByLabelText('Hold to talk')).toBeNull();
  expect(screen.getByLabelText('Command input')).toBeTruthy();
});

test('voice cannot approve: with an approval on screen the mic is off, and speech never reaches approve', async () => {
  const fake = fakeSpeech();
  awaitApproval('request-A', 'daemon-approval-1');
  await render(<HomeScreen actions={actions} speech={() => fake.api} />);
  expect(screen.getByText('APPROVAL REQUIRED')).toBeTruthy();
  const mic = screen.getByLabelText('Hold to talk');
  expect(mic.props.accessibilityState).toMatchObject({ disabled: true });
  await fireEvent(mic, 'pressIn');
  await act(async () => {
    fake.emit('result', { isFinal: true, results: [{ transcript: 'approve' }] });
  });
  expect(fake.calls).toEqual([]);
  expect(actions.approve).not.toHaveBeenCalled();
  expect(mockConfirm).not.toHaveBeenCalled();
});

test('"Approve on phone" opens the biometric prompt; the approval is sent only once it passes', async () => {
  awaitApproval('request-A', 'daemon-approval-1');
  useApprovalFocusStore.getState().focus('daemon-approval-1', true);
  await render(<HomeScreen actions={actions} />);
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledWith('Approve: rm -rf build'));
  await waitFor(() => expect(actions.approve).toHaveBeenCalledWith('request-A', 'daemon-approval-1'));
  expect(actions.approve).toHaveBeenCalledTimes(1);
  expect(useApprovalFocusStore.getState().approvalId).toBeNull();
});

test('"Approve on phone" without device confirmation sends nothing', async () => {
  mockConfirm.mockResolvedValue({ ok: false, reason: 'no_lock', message: 'Enable a screen lock to approve this action.' });
  awaitApproval('request-A', 'daemon-approval-1');
  useApprovalFocusStore.getState().focus('daemon-approval-1', true);
  await render(<HomeScreen actions={actions} />);
  await screen.findByText('Enable a screen lock to approve this action.');
  expect(actions.approve).not.toHaveBeenCalled();
  expect(actions.deny).not.toHaveBeenCalled();
});

test('a focused approval is the one shown; opening it without confirm asks for nothing', async () => {
  awaitApproval('request-A', 'daemon-approval-1');
  awaitApproval('request-B', 'daemon-approval-2');
  useApprovalFocusStore.getState().focus('daemon-approval-1', false);
  await render(<HomeScreen actions={actions} />);
  expect(screen.getByLabelText('You asked: clean up the build folder')).toBeTruthy();
  await fireEvent.press(screen.getByLabelText('Deny'));
  expect(actions.deny).toHaveBeenCalledWith('request-A', 'daemon-approval-1');
  expect(mockConfirm).not.toHaveBeenCalled();
});
