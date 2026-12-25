import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { useApprovalFocusStore } from '../stores/approvalFocusStore';
import { useCommandStore } from '../stores/commandStore';
import { useInboxStore } from '../stores/inboxStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import type { SpeechApi, SpeechPermission } from '../lib/voice';
import type { InboxItem } from '../lib/inboxProtocol';
import { InboxScreen } from './InboxScreen';

// Part 3 (161, 167): the inbox screen and the voice agent on it, with the real
// stores. Approve only brings the card up (focus + biometric on the command
// screen); Deny is the card's deny; voice never decides and its requests need
// a tap and the biometric prompt.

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
    getPermissionsAsync: async () => permission,
    requestPermissionsAsync: async () => permission,
    start: (options) => { calls.push('start:' + String(options.requiresOnDeviceRecognition)); },
    stop: () => undefined,
    abort: () => undefined,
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
  return { api, emit, calls };
}

const workspace = { id: 'office', name: 'Office server', host: 'example.test', port: 8472, deviceId: 'device-1', plaintextConfirmedHost: 'example.test' };

const ITEMS: InboxItem[] = [
  { id: 'approval:a1', kind: 'approval', title: 'rm -rf build', detail: 'destructive', risk: 'destructive', source: 'commands', createdAt: 1, urgency: 90, approvalId: 'a1', actions: ['approve', 'deny'] },
  { id: 'approval:z9', kind: 'question', title: 'API task waits', detail: '', risk: 'write', source: 'commands', createdAt: 2, urgency: 60, approvalId: 'z9', actions: ['approve', 'deny'] },
];

function makeActions() {
  return {
    inbox: jest.fn(async () => ITEMS),
    deny: jest.fn(() => true),
    readOnly: jest.fn(async () => 'Healthy. CPU 12%.'),
    send: jest.fn(() => true),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockConfirm.mockResolvedValue({ ok: true, method: 'device' });
  useWorkspaceStore.setState({ workspaces: [workspace], activeId: workspace.id, loaded: true });
  useCommandStore.getState().setWorkspace(workspace.id);
  useCommandStore.getState().clear();
  useInboxStore.getState().clear();
  useApprovalFocusStore.getState().clear();
  useSettingsStore.setState({ ...useSettingsStore.getInitialState(), loaded: true });
  // a1 has a card on this phone; z9 does not.
  const store = useCommandStore.getState();
  store.addCommand('clean up the build folder', 'req-1');
  store.markAwaitingApproval('req-1', { approvalId: 'a1', message: 'Deletes files.', command: 'rm -rf build', reasons: ['rm'], expiresAt: Date.now() + 60_000 });
});

test('lists the items, and Approve only brings the card up with its biometric prompt', async () => {
  const actions = makeActions();
  const openHome = jest.fn();
  await render(<InboxScreen actions={actions} openHome={openHome} />);
  await waitFor(() => expect(screen.getByTestId('inbox-row-approval:a1')).toBeTruthy());
  expect(useInboxStore.getState().waiting).toBe(2);
  await fireEvent.press(screen.getByTestId('inbox-approve-approval:a1'));
  expect(useApprovalFocusStore.getState()).toMatchObject({ approvalId: 'a1', confirm: true });
  expect(openHome).toHaveBeenCalledTimes(1);
  expect(mockConfirm).not.toHaveBeenCalled();
  expect(actions.send).not.toHaveBeenCalled();
});

test('Deny is the card deny; an item with no card here cannot be decided', async () => {
  const actions = makeActions();
  await render(<InboxScreen actions={actions} />);
  await waitFor(() => expect(screen.getByTestId('inbox-row-approval:a1')).toBeTruthy());
  const entryId = useCommandStore.getState().commands[0]?.id;
  await fireEvent.press(screen.getByTestId('inbox-deny-approval:a1'));
  expect(actions.deny).toHaveBeenCalledWith(entryId, 'a1');
  await fireEvent.press(screen.getByTestId('inbox-approve-approval:z9'));
  expect(screen.getByTestId('inbox-message').props.children).toMatch(/no card/);
  expect(useApprovalFocusStore.getState().approvalId).toBeNull();
});

test('the voice agent is off by default', async () => {
  await render(<InboxScreen actions={makeActions()} />);
  await waitFor(() => expect(screen.getByTestId('inbox-row-approval:a1')).toBeTruthy());
  expect(screen.queryByTestId('voice-agent')).toBeNull();
});

test('voice: a decision is refused, a read is instant, anything else needs a tap and the biometric prompt', async () => {
  useSettingsStore.setState({ voiceAgent: true });
  const speech = fakeSpeech();
  const actions = makeActions();
  await render(<InboxScreen actions={actions} speech={() => speech.api} />);
  await waitFor(() => expect(screen.getByTestId('voice-agent')).toBeTruthy());

  const say = async (words: string) => {
    const before = speech.calls.length;
    await fireEvent(screen.getByLabelText('Hold to talk'), 'pressIn');
    await waitFor(() => expect(speech.calls.length).toBeGreaterThan(before));
    await fireEvent(screen.getByLabelText('Stop listening'), 'pressOut');
    await act(async () => {
      speech.emit('result', { isFinal: true, results: [{ transcript: words }] });
      speech.emit('end');
    });
  };

  await say('approve');
  await waitFor(() => expect(screen.getByTestId('voice-agent-said').props.children).toMatch(/can not approve/));
  expect(actions.send).not.toHaveBeenCalled();
  expect(actions.readOnly).not.toHaveBeenCalled();
  expect(useApprovalFocusStore.getState().approvalId).toBeNull();

  await say('what is the status');
  await waitFor(() => expect(actions.readOnly).toHaveBeenCalledWith('/health'));
  expect(actions.send).not.toHaveBeenCalled();

  await say('restart nginx');
  await waitFor(() => expect(screen.getByTestId('voice-proposal')).toBeTruthy());
  expect(actions.send).not.toHaveBeenCalled();

  mockConfirm.mockResolvedValueOnce({ ok: false, reason: 'cancelled', message: 'Cancelled.' });
  await fireEvent.press(screen.getByTestId('voice-proposal-send'));
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1));
  expect(actions.send).not.toHaveBeenCalled();

  await fireEvent.press(screen.getByTestId('voice-proposal-send'));
  await waitFor(() => expect(actions.send).toHaveBeenCalledWith('restart nginx'));
  expect(mockConfirm).toHaveBeenCalledTimes(2);
});
