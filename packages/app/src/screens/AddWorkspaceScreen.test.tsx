import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { FetchLike } from '../lib/inviteRedeem';
import { WorkspaceStorage, WORKSPACES_KEY, type KeyValueStore } from '../lib/storage';
import { configureWorkspaceStorage, useWorkspaceStore } from '../stores/workspaceStore';
import { AddWorkspaceScreen } from './AddWorkspaceScreen';

const mockFetch = jest.fn<ReturnType<FetchLike>, Parameters<FetchLike>>();
jest.mock('../lib/inviteRedeem', () => {
  const actual = jest.requireActual<typeof import('../lib/inviteRedeem')>('../lib/inviteRedeem');
  return { ...actual, redeemInvite: (request: Parameters<typeof actual.redeemInvite>[0]) => actual.redeemInvite(request, mockFetch) };
});
jest.mock('../lib/random', () => ({
  secureRandomBytes: (length: number) => new Uint8Array(length).fill(17),
}));

const token = 'vgi_' + 'A'.repeat(43);
const deviceId = 'a'.repeat(24);
const secret = 'b'.repeat(64);
const id = 'ws-1111111111111111';
const goBack = jest.fn();
let data: Map<string, string>;

function success() {
  return { ok: true, status: 200, json: async () => ({ deviceId, secret }) };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFetch.mockReset().mockResolvedValue(success());
  data = new Map();
  const secureStore: KeyValueStore = {
    getItemAsync: async key => data.get(key) ?? null,
    setItemAsync: async (key, value) => { data.set(key, value); },
    deleteItemAsync: async key => { data.delete(key); },
  };
  configureWorkspaceStorage(new WorkspaceStorage(secureStore));
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
});

async function fillInvite(host = '192.168.1.20') {
  await fireEvent.press(screen.getByRole('button', { name: 'INVITE TOKEN' }));
  for (const [label, value] of Object.entries({ NAME: 'Studio', HOST: host, 'YOUR NAME': 'My phone', 'INVITE TOKEN': token })) {
    await fireEvent.changeText(screen.getByLabelText(label), value);
  }
}

async function submit() {
  await fireEvent.press(screen.getByRole('button', { name: 'CONNECT SERVER' }));
}

function expectSaved(host: string, consented: boolean) {
  expect(useWorkspaceStore.getState().workspaces).toEqual([{
    id, name: 'Studio', host, port: 8472, deviceId,
    ...(consented ? { plaintextConfirmedHost: host } : {}),
  }]);
  expect(data.get('vigyl.secret.' + id)).toBe(secret);
  expect(data.get(WORKSPACES_KEY)).not.toContain(secret);
  expect(data.get(WORKSPACES_KEY)).not.toContain(token);
  expect(JSON.stringify(useWorkspaceStore.getState())).not.toContain(secret);
  expect(screen.getByLabelText('INVITE TOKEN')).toHaveDisplayValue('');
  expect(goBack).toHaveBeenCalledTimes(1);
}

test('device key is the default and still saves through the existing form', async () => {
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  expect(screen.getByLabelText('PORT')).toHaveDisplayValue('8472');
  for (const [label, value] of Object.entries({ NAME: 'Studio', HOST: 'localhost', 'DEVICE ID': deviceId, SECRET: secret })) {
    await fireEvent.changeText(screen.getByLabelText(label), value);
  }
  await submit();
  await waitFor(() => expect(goBack).toHaveBeenCalledTimes(1));
  expect(useWorkspaceStore.getState().workspaces).toEqual([{ id, name: 'Studio', host: 'localhost', port: 8472, deviceId }]);
  expect(data.get('vigyl.secret.' + id)).toBe(secret);
  expect(mockFetch).not.toHaveBeenCalled();
});

test('LAN invite does not fetch before consent; confirmation saves credentials and host consent', async () => {
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  await fillInvite();
  expect(screen.getByLabelText('PORT')).toHaveDisplayValue('8472');
  await submit();
  expect(await screen.findByText('Not encrypted')).toBeTruthy();
  expect(mockFetch).not.toHaveBeenCalled();
  expect(goBack).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'SEND OVER PLAIN HTTP' }));
  await waitFor(() => expect(goBack).toHaveBeenCalledTimes(1));
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expectSaved('192.168.1.20', true);
});

test('loopback invite needs no consent and saves without a plaintext host marker', async () => {
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  await fillInvite('localhost');
  await submit();
  await waitFor(() => expect(goBack).toHaveBeenCalledTimes(1));
  expect(screen.queryByText('Not encrypted')).toBeNull();
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expectSaved('localhost', false);
});

test('server refusal shows an alert and clears the token but keeps the other fields', async () => {
  mockFetch.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'Invite expired.' }) });
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  await fillInvite('localhost');
  await submit();
  expect(await screen.findByRole('alert')).toHaveTextContent('Invite expired.');
  expect(screen.getByLabelText('INVITE TOKEN')).toHaveDisplayValue('');
  expect(screen.getByLabelText('HOST')).toHaveDisplayValue('localhost');
  expect(data.size).toBe(0);
  expect(goBack).not.toHaveBeenCalled();
});

test('invite token does not offer autofill or password saving', async () => {
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  await fillInvite();
  expect(screen.getByLabelText('INVITE TOKEN').props).toMatchObject({
    autoComplete: 'off', textContentType: 'none', importantForAutofill: 'no',
    autoCorrect: false, autoCapitalize: 'none', secureTextEntry: false,
  });
});

test('editing a host after consent asks again before fetching', async () => {
  mockFetch.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'Invite expired.' }) });
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  await fillInvite();
  await submit();
  await fireEvent.press(await screen.findByRole('button', { name: 'SEND OVER PLAIN HTTP' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Invite expired.');
  expect(mockFetch).toHaveBeenCalledTimes(1);
  await fireEvent.changeText(screen.getByLabelText('HOST'), '192.168.1.21');
  await fireEvent.changeText(screen.getByLabelText('INVITE TOKEN'), token);
  await submit();
  expect(await screen.findByText('Not encrypted')).toBeTruthy();
  expect(mockFetch).toHaveBeenCalledTimes(1);
  await fireEvent.press(screen.getByRole('button', { name: 'SEND OVER PLAIN HTTP' }));
  await waitFor(() => expect(goBack).toHaveBeenCalledTimes(1));
  expectSaved('192.168.1.21', true);
});

test('cancelling consent and switching modes both discard the token', async () => {
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  await fillInvite();
  await submit();
  await fireEvent.press(await screen.findByRole('button', { name: 'CANCEL' }));
  expect(screen.getByLabelText('INVITE TOKEN')).toHaveDisplayValue('');
  expect(mockFetch).not.toHaveBeenCalled();
  await fireEvent.changeText(screen.getByLabelText('INVITE TOKEN'), token);
  await fireEvent.press(screen.getByRole('button', { name: 'DEVICE KEY' }));
  await fireEvent.press(screen.getByRole('button', { name: 'INVITE TOKEN' }));
  expect(screen.getByLabelText('INVITE TOKEN')).toHaveDisplayValue('');
});

test('empty fields are reported without fetching', async () => {
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  await fireEvent.press(screen.getByRole('button', { name: 'INVITE TOKEN' }));
  await fireEvent.changeText(screen.getByLabelText('PORT'), '');
  await submit();
  expect(screen.getAllByRole('alert')).toHaveLength(5);
  expect(mockFetch).not.toHaveBeenCalled();
});

test('redeeming disables inputs and prevents double submit while awaiting a reply', async () => {
  let release!: (value: Awaited<ReturnType<FetchLike>>) => void;
  mockFetch.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  await fillInvite('localhost');
  await submit();
  expect(screen.getByLabelText('HOST').props.editable).toBe(false);
  expect(screen.getByLabelText('INVITE TOKEN').props.editable).toBe(false);
  expect(screen.getByRole('button', { name: 'DEVICE KEY' })).toBeDisabled();
  await fireEvent.press(screen.getByRole('button', { name: 'SAVING...' }));
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(goBack).not.toHaveBeenCalled();
  await act(async () => { release(success()); });
  await waitFor(() => expect(goBack).toHaveBeenCalledTimes(1));
  expectSaved('localhost', false);
});

test('leaving the form with a pending consent does not retain the token on a new mount', async () => {
  const view = await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  await fillInvite();
  await submit();
  expect(await screen.findByText('Not encrypted')).toBeTruthy();
  await view.unmount();
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  await fireEvent.press(screen.getByRole('button', { name: 'INVITE TOKEN' }));
  expect(screen.getByLabelText('INVITE TOKEN')).toHaveDisplayValue('');
  expect(screen.queryByText('Not encrypted')).toBeNull();
  expect(mockFetch).not.toHaveBeenCalled();
});
