import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { WorkspaceStorage, WORKSPACES_KEY, type KeyValueStore } from '../lib/storage';
import { sampleServer } from '../lib/serverInfo.fixture';
import { Navigation } from '../navigation';
import { useCommandStore } from '../stores/commandStore';
import { useConnectionStore } from '../stores/connectionStore';
import { configureWorkspaceStorage, useWorkspaceStore } from '../stores/workspaceStore';
import { AddWorkspaceScreen } from './AddWorkspaceScreen';
import { WorkspacesScreen } from './WorkspacesScreen';

jest.mock('../lib/random', () => ({
  secureRandomBytes: (length: number) => new Uint8Array(length).fill(17),
}));
jest.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: jest.fn().mockResolvedValue(undefined),
}));

const secret = '0123456789abcdef'.repeat(4);
const office = { id: 'office', name: 'Office', host: 'office.test', port: 8472, deviceId: 'device-office' };
const home = { id: 'home', name: 'Home', host: 'home.test', port: 8472, deviceId: 'device-home' };
const draft = { NAME: 'Studio', HOST: 'studio.test', PORT: '9000', 'DEVICE ID': 'device-studio', SECRET: secret };
const newId = 'ws-1111111111111111';
let data: Map<string, string>;
let storage: WorkspaceStorage;
const navigate = jest.fn();
const goBack = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  data = new Map();
  const secureStore: KeyValueStore = {
    getItemAsync: async key => data.get(key) ?? null,
    setItemAsync: async (key, value) => { data.set(key, value); },
    deleteItemAsync: async key => { data.delete(key); },
  };
  storage = new WorkspaceStorage(secureStore);
  configureWorkspaceStorage(storage);
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  useConnectionStore.getState().reset();
  useCommandStore.getState().setWorkspace(null);
  useCommandStore.getState().clear();
});

async function seed() {
  await useWorkspaceStore.getState().addWorkspace(home, secret);
  await useWorkspaceStore.getState().addWorkspace(office, secret);
}

async function fillForm(values: Partial<typeof draft> = {}) {
  for (const [label, value] of Object.entries({ ...draft, ...values })) {
    await fireEvent.changeText(screen.getByLabelText(label), value);
  }
}

function expectSecretNotRendered() {
  for (const fragment of new Set([secret, ...Array.from({ length: secret.length - 7 }, (_, i) => secret.slice(i, i + 8))])) {
    expect(screen.queryByText(fragment, { exact: false, includeHiddenElements: true })).toBeNull();
    expect(screen.queryByLabelText(fragment, { exact: false, includeHiddenElements: true })).toBeNull();
  }
}

test('selecting a card moves the active badge and updates its accessible name', async () => {
  await seed();
  await render(<WorkspacesScreen navigation={{ navigate }} />);
  expect(within(screen.getByRole('button', { name: 'Office, office.test:8472, active' })).getByText('ACTIVE')).toBeTruthy();
  const inactive = screen.getByRole('button', { name: 'Home, home.test:8472' });
  expect(within(inactive).queryByText('ACTIVE')).toBeNull();
  await fireEvent.press(inactive);
  expect(useWorkspaceStore.getState().activeId).toBe(home.id);
  expect(within(screen.getByRole('button', { name: 'Home, home.test:8472, active' })).getByText('ACTIVE')).toBeTruthy();
  expect(within(screen.getByRole('button', { name: 'Office, office.test:8472' })).queryByText('ACTIVE')).toBeNull();
});

test('DELETE confirms inline, CANCEL keeps the secret, and REMOVE deletes it', async () => {
  await seed();
  const remove = jest.spyOn(storage, 'removeWorkspace');
  await render(<WorkspacesScreen navigation={{ navigate }} />);
  const question = 'Remove Office? Its secret is deleted from this phone.';
  await fireEvent.press(screen.getByRole('button', { name: 'Delete Office' }));
  expect(screen.getByText(question)).toBeTruthy();
  expect(remove).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Cancel removal of Office' }));
  expect(screen.queryByText(question)).toBeNull();
  expect(screen.getByRole('button', { name: 'Office, office.test:8472, active' })).toBeTruthy();
  expect(data.get('vigyl.secret.office')).toBe(secret);
  await fireEvent.press(screen.getByRole('button', { name: 'Delete Office' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Remove Office' }));
  await waitFor(() => expect(screen.queryByText(question)).toBeNull());
  expect(remove).toHaveBeenCalledWith(office.id);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(data.has('vigyl.secret.office')).toBe(false);
  expect(data.get('vigyl.secret.home')).toBe(secret);
  expect(useWorkspaceStore.getState().workspaces).toEqual([home]);
  expect(screen.getByRole('button', { name: 'Home, home.test:8472, active' })).toBeTruthy();
});

test('a rejected removal keeps the card and displays a safe error', async () => {
  await seed();
  jest.spyOn(storage, 'removeWorkspace').mockRejectedValueOnce(new Error(secret));
  await render(<WorkspacesScreen navigation={{ navigate }} />);
  await fireEvent.press(screen.getByRole('button', { name: 'Delete Office' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Remove Office' }));
  expect(await screen.findByText('Could not remove server. Try again.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Office, office.test:8472, active' })).toBeTruthy();
  expect(data.get('vigyl.secret.office')).toBe(secret);
  expectSecretNotRendered();
});

test.each(['0', '70000'])('marks every invalid field with its own message (port %s)', async port => {
  const save = jest.spyOn(storage, 'saveWorkspace');
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  expect(screen.getByLabelText('PORT')).toHaveDisplayValue('8472');
  expect(screen.getByLabelText('PORT').props.keyboardType).toBe('number-pad');
  await fillForm({ NAME: '', HOST: 'ws://studio.test', PORT: port, 'DEVICE ID': '', SECRET: 'short' });
  await fireEvent.press(screen.getByRole('button', { name: 'CONNECT SERVER' }));
  for (const message of [
    'Give the server a name.',
    'Use a hostname or IP address only, without ws://, a port or a path.',
    'Port must be a whole number from 1 to 65535.',
    'Paste the device id from `vigyl device add`.',
    'That secret is too short to be one from `vigyl device add`.',
  ]) {
    expect(screen.getByText(message)).toBeTruthy();
  }
  expect(save).not.toHaveBeenCalled();
  expect(data.size).toBe(0);
  expect(goBack).not.toHaveBeenCalled();
});

test('saving stores the secret separately, clears all five inputs and navigates back', async () => {
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  await fillForm();
  const input = screen.getByLabelText('SECRET');
  expect(input.props).toMatchObject({ secureTextEntry: true, autoCorrect: false, autoCapitalize: 'none', autoComplete: 'off' });
  expectSecretNotRendered();
  await fireEvent.press(screen.getByRole('button', { name: 'CONNECT SERVER' }));
  await waitFor(() => expect(goBack).toHaveBeenCalledTimes(1));
  for (const label of Object.keys(draft)) expect(screen.getByLabelText(label)).toHaveDisplayValue('');
  expect(data.get('vigyl.secret.' + newId)).toBe(secret);
  expect(data.get(WORKSPACES_KEY)).not.toContain(secret);
  expect(JSON.stringify(useWorkspaceStore.getState())).not.toContain(secret);
  expect(useWorkspaceStore.getState().activeId).toBe(newId);
  expectSecretNotRendered();
});

test('a rejected save clears only the secret and keeps the form available for retry', async () => {
  jest.spyOn(storage, 'saveWorkspace').mockRejectedValueOnce(new Error(secret));
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  await fillForm();
  await fireEvent.press(screen.getByRole('button', { name: 'CONNECT SERVER' }));
  expect(await screen.findByText('Could not save server. Enter the secret again and retry.')).toBeTruthy();
  for (const [label, value] of Object.entries(draft)) {
    expect(screen.getByLabelText(label)).toHaveDisplayValue(label === 'SECRET' ? '' : value);
  }
  expect(screen.getByRole('button', { name: 'CONNECT SERVER' })).toBeEnabled();
  expect(goBack).not.toHaveBeenCalled();
  expect(data.size).toBe(0);
  expectSecretNotRendered();
});

test('two presses during a pending save only save once and cannot navigate early', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const actualSave = storage.saveWorkspace.bind(storage);
  const save = jest.spyOn(storage, 'saveWorkspace').mockImplementation(async (workspace, value) => {
    await pending;
    await actualSave(workspace, value);
  });
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  await fillForm();
  const connect = screen.getByRole('button', { name: 'CONNECT SERVER' });
  await fireEvent.press(connect);
  const saving = screen.getByRole('button', { name: 'SAVING...' });
  expect(saving).toBeDisabled();
  await fireEvent.press(saving);
  expect(save).toHaveBeenCalledTimes(1);
  expect(goBack).not.toHaveBeenCalled();
  expect(screen.getByLabelText('SECRET')).toHaveDisplayValue(secret);
  await act(async () => { release(); });
  await waitFor(() => expect(goBack).toHaveBeenCalledTimes(1));
  expect(save).toHaveBeenCalledTimes(1);
});

test('ADD SERVER opens the real stack form and returns to the new active card, without rendering the secret', async () => {
  await render(<Navigation actions={{ send: jest.fn(), approve: jest.fn(), deny: jest.fn() }} />);
  await fireEvent.press(screen.getByTestId('tab-servers'));
  expect(await screen.findByText('No servers added yet')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: '+ ADD SERVER' }));
  expect(await screen.findByRole('header', { name: 'ADD SERVER' })).toBeTruthy();
  await fillForm();
  await fireEvent.press(screen.getByRole('button', { name: 'CONNECT SERVER' }));
  const card = await screen.findByRole('button', { name: 'Studio, studio.test:9000, active' });
  expect(within(card).getByText('ACTIVE')).toBeTruthy();
  expect(data.get('vigyl.secret.' + newId)).toBe(secret);
  expect(JSON.stringify(useWorkspaceStore.getState())).not.toContain(secret);
  expectSecretNotRendered();
  for (const tab of ['cmd', 'agents', 'history', 'servers']) {
    await fireEvent.press(screen.getByTestId('tab-' + tab));
    expectSecretNotRendered();
  }
});

test('the secret field never offers to save the secret to a password manager', async () => {
  // Found in review: on iOS a secureTextEntry field triggers "Save Password?",
  // which would put the device secret in iCloud Keychain and sync it off the
  // phone, undoing WHEN_UNLOCKED_THIS_DEVICE_ONLY. Android autofill likewise.
  await render(<AddWorkspaceScreen navigation={{ goBack }} />);
  expect(screen.getByLabelText('SECRET').props).toMatchObject({ textContentType: 'none', importantForAutofill: 'no' });
  expect(screen.getByLabelText('DEVICE ID').props).toMatchObject({ textContentType: 'none', importantForAutofill: 'no' });
});

test('INFO opens the active server in the Servers stack and is hidden without one', async () => {
  const serverInfo = jest.fn().mockResolvedValue(sampleServer);
  await render(<Navigation actions={{ send: jest.fn(), approve: jest.fn(), deny: jest.fn(), serverInfo }} />);
  await fireEvent.press(screen.getByTestId('tab-servers'));
  expect(await screen.findByText('No servers added yet')).toBeTruthy();
  expect(screen.queryByText('INFO')).toBeNull();
  await act(seed);
  expect(screen.getAllByText('INFO')).toHaveLength(1);
  await fireEvent.press(screen.getByRole('button', { name: 'INFO' }));
  expect(await screen.findByRole('header', { name: sampleServer.name })).toBeTruthy();
  expect(serverInfo).toHaveBeenCalledTimes(1);
  expect(screen.getAllByTestId(/^tab-/)).toHaveLength(4);
});

test('TEAM is a Servers stack route, not a fifth bottom tab', async () => {
  const team = {
    team: jest.fn().mockResolvedValue({ seats: { used: 1, limit: 3 }, members: [], pendingInvites: [], isAdmin: false }),
    invite: jest.fn(),
    removeMember: jest.fn(),
  };
  const oncall = jest.fn().mockResolvedValue({ status: 'oncall', current: null, upcoming: [], members: [], isAdmin: false });
  await render(<Navigation actions={{ send: jest.fn(), approve: jest.fn(), deny: jest.fn(), oncall }} team={team} />);
  expect(screen.getAllByTestId(/^tab-/).map(tab => tab.props.testID)).toEqual(['tab-cmd', 'tab-agents', 'tab-history', 'tab-servers']);
  await fireEvent.press(screen.getByTestId('tab-servers'));
  await fireEvent.press(await screen.findByRole('button', { name: 'TEAM' }));
  expect(await screen.findByRole('header', { name: 'TEAM' })).toBeTruthy();
  expect(await screen.findByText('1 / 3')).toBeTruthy();
  expect(team.team).toHaveBeenCalledTimes(1);
  await fireEvent.press(screen.getByRole('button', { name: 'ON CALL' }));
  expect(await screen.findByText('Nobody is on call')).toBeTruthy();
  expect(oncall).toHaveBeenCalledTimes(1);
  expect(screen.getAllByTestId(/^tab-/).map(tab => tab.props.testID)).toEqual(['tab-cmd', 'tab-agents', 'tab-history', 'tab-servers']);
});

test('PLANS opens the real Servers stack paywall with billing, keeping four bottom tabs', async () => {
  const billing = { billing: jest.fn().mockResolvedValue({
    plan: 'free', used: 12, limit: 100,
    upgradeUrl: 'https://vigyl.example/pricing',
    checkoutUrl: 'https://billing.example/checkout',
  }) };
  await render(<Navigation actions={{ send: jest.fn(), approve: jest.fn(), deny: jest.fn() }} billing={billing} />);
  await fireEvent.press(screen.getByTestId('tab-servers'));
  expect(await screen.findByRole('button', { name: 'TEAM' })).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'PLANS' }));
  expect(await screen.findByRole('header', { name: 'UPGRADE VIGYL' })).toBeTruthy();
  expect(await screen.findByText('12 / 100 commands this month')).toBeTruthy();
  expect(billing.billing).toHaveBeenCalledTimes(1);
  expect(screen.getAllByTestId(/^tab-/).map(tab => tab.props.testID)).toEqual(['tab-cmd', 'tab-agents', 'tab-history', 'tab-servers']);
});
