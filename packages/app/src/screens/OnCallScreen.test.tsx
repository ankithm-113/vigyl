import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { OnCallRequestError, type OnCallSnapshot } from '../lib/oncallProtocol';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { OnCallScreen } from './OnCallScreen';

const ari = { deviceId: 'a'.repeat(24), name: 'Ari' };
const kai = { deviceId: 'b'.repeat(24), name: 'Kai' };
const current = {
  ...ari, id: 'sh_' + 'a'.repeat(12), you: true, start: '2027-01-10T02:00:00Z', end: '2027-01-10T08:00:00Z',
};
const next = {
  ...kai, id: 'sh_' + 'b'.repeat(12), you: false, start: '2027-01-11T09:00:00Z', end: '2027-01-11T17:00:00Z',
};
const admin: OnCallSnapshot = { status: 'oncall', isAdmin: true, members: [ari, kai], current, upcoming: [next] };
const member = { ...admin, isAdmin: false, members: [] };
const actions = (snapshot: OnCallSnapshot) => ({
  oncall: jest.fn().mockResolvedValue(snapshot), addShift: jest.fn(), removeShift: jest.fn(),
});
const press = (name: string | RegExp) => fireEvent.press(screen.getByRole('button', { name }));

test('members see current and upcoming local times and cannot edit', async () => {
  const api = actions(member);
  await render(<OnCallScreen {...api} />);
  expect(await screen.findByText('Ari')).toBeTruthy();
  expect(screen.getByText('YOU')).toBeTruthy();
  expect(screen.getByText('Until ' + new Date(current.end).toLocaleString())).toBeTruthy();
  expect(screen.getByText('Kai')).toBeTruthy();
  expect(screen.getByText(new Date(next.start).toLocaleString() + ' – ' + new Date(next.end).toLocaleString())).toBeTruthy();
  expect(screen.queryByText('ADD SHIFT')).toBeNull();
  expect(screen.queryByText('REMOVE')).toBeNull();
  api.oncall.mockResolvedValue({ ...member, current: null, upcoming: [] });
  await press('REFRESH');
  expect(await screen.findByText('Nobody is on call')).toBeTruthy();
  expect(screen.getByText('No upcoming shifts')).toBeTruthy();
});

test('admin picks a member, corrects invalid dates and submits local times as UTC', async () => {
  const api = actions({ ...admin, upcoming: [] });
  api.addShift.mockRejectedValueOnce(new OnCallRequestError('Shifts cannot overlap.')).mockResolvedValue(admin);
  await render(<OnCallScreen {...api} />);
  await press('ADD SHIFT');
  await fireEvent.press(screen.getByRole('radio', { name: 'Kai' }));
  const change = (label: string, value: string) => fireEvent.changeText(screen.getByLabelText(label), value);
  await change('Start', '2027-02-29 09:00');
  await change('End', '2027-01-11 17:00');
  await press('SAVE SHIFT');
  expect(screen.getByRole('alert')).toHaveTextContent(/valid local date/);
  await change('Start', '2027-01-11 18:00');
  await press('SAVE SHIFT');
  expect(screen.getByRole('alert')).toHaveTextContent(/after start/);
  expect(api.addShift).not.toHaveBeenCalled();
  await change('Start', '2027-01-11 09:00');
  await press('SAVE SHIFT');
  expect(api.addShift).toHaveBeenCalledWith(kai.deviceId, new Date(2027, 0, 11, 9).toISOString(), new Date(2027, 0, 11, 17).toISOString());
  expect(await screen.findByRole('alert')).toHaveTextContent('Shifts cannot overlap.');
  await press('SAVE SHIFT');
  expect(await screen.findByText('Shift added.')).toBeTruthy();
  expect(screen.getByText('Kai')).toBeTruthy();
  expect(screen.queryByLabelText('Start')).toBeNull();
});

test('admins confirm removal on each current or upcoming shift and can cancel', async () => {
  const api = actions(admin);
  api.removeShift.mockResolvedValueOnce({ ...admin, current: null }).mockResolvedValueOnce({ ...admin, current: null, upcoming: [] });
  await render(<OnCallScreen {...api} />);
  await press(/^Remove Ari /);
  expect(screen.getByText('Remove this shift for Ari?')).toBeTruthy();
  await press('CANCEL');
  await press(/^Remove Ari /);
  expect(api.removeShift).not.toHaveBeenCalled();
  await press('CONFIRM REMOVE');
  expect(api.removeShift).toHaveBeenCalledWith(current.id);
  expect(await screen.findByText('Nobody is on call')).toBeTruthy();
  await press(/^Remove Kai /);
  expect(api.removeShift).toHaveBeenCalledTimes(1);
  await press('CONFIRM REMOVE');
  expect(api.removeShift).toHaveBeenLastCalledWith(next.id);
  expect(await screen.findByText('No upcoming shifts')).toBeTruthy();
});

test('a server switch discards a pending confirmation and its admin controls', async () => {
  const api = actions(admin);
  await render(<OnCallScreen {...api} />);
  await press(/^Remove Kai /);
  api.oncall.mockResolvedValue({ ...member, current: null, upcoming: [] });
  const previous = useWorkspaceStore.getState().activeId;
  await act(() => useWorkspaceStore.setState({ activeId: 'other' }));
  expect(await screen.findByText('Nobody is on call')).toBeTruthy();
  expect(screen.queryByText('CONFIRM REMOVE')).toBeNull();
  expect(screen.queryByText('ADD SHIFT')).toBeNull();
  expect(api.removeShift).not.toHaveBeenCalled();
  await act(() => useWorkspaceStore.setState({ activeId: previous }));
});
