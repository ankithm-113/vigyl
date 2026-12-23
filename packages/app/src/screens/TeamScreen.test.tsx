import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { TeamRequestError, type TeamSnapshot } from '../lib/teamProtocol';
import { TeamScreen } from './TeamScreen';

const expiresAt = '2026-12-04T12:00:00.000Z';
const admin: TeamSnapshot = {
  seats: { used: 2, limit: 5 },
  members: [
    { deviceId: 'a'.repeat(24), name: 'My phone', role: 'admin', addedAt: expiresAt, lastSeen: new Date(Date.now() - 120_000).toISOString(), you: true },
    { deviceId: 'b'.repeat(24), name: 'Teammate', role: 'member', addedAt: expiresAt, you: false },
  ],
  pendingInvites: [{ expiresAt }],
  isAdmin: true,
};

function actions(snapshot = admin) {
  return {
    team: jest.fn().mockResolvedValue(snapshot),
    invite: jest.fn(),
    removeMember: jest.fn(),
  };
}

test('loads seats, member roles, own device, last seen and pending expiry; refresh reads again', async () => {
  const team = actions();
  await render(<TeamScreen team={team} />);
  expect(await screen.findByText('2 / 5')).toBeTruthy();
  for (const text of ['SEATS', 'My phone', 'ADMIN', 'YOU', 'Teammate', 'MEMBER', 'Last seen: 2m ago', 'Last seen: never', 'PENDING INVITES: 1', 'Expires: ' + new Date(expiresAt).toLocaleString()]) {
    expect(screen.getByText(text)).toBeTruthy();
  }
  expect(team.team).toHaveBeenCalledTimes(1);
  await fireEvent.press(screen.getByRole('button', { name: 'REFRESH' }));
  expect(team.team).toHaveBeenCalledTimes(2);
});

test('unlimited seats show usage and let an admin create an invite', async () => {
  const team = actions({ ...admin, seats: { used: 2, limit: null } });
  const token = 'vgi_' + 'A'.repeat(43);
  team.invite.mockResolvedValue({ token, expiresAt });
  await render(<TeamScreen team={team} />);
  expect(await screen.findByText('2 used · unlimited')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'INVITE' }));
  expect(team.invite).toHaveBeenCalledTimes(1);
  expect(await screen.findByText(token)).toBeTruthy();
});

test('members see no invite or remove controls', async () => {
  const team = actions({ ...admin, isAdmin: false, members: admin.members.map(m => ({ ...m, you: m.role === 'member' })) });
  await render(<TeamScreen team={team} />);
  expect(await screen.findByText('YOU')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'INVITE' })).toBeNull();
  expect(screen.queryByText('REMOVE')).toBeNull();
});

test('admin invites are selectable; both close paths discard the token and refresh pending invites', async () => {
  const first = 'vgi_' + 'A'.repeat(43);
  const second = 'vgi_' + 'B'.repeat(43);
  const team = actions();
  team.team.mockResolvedValueOnce(admin).mockResolvedValue({ ...admin, pendingInvites: [{ expiresAt }, { expiresAt }] });
  const tokenExpiry = '2026-12-04T13:00:00.000Z';
  team.invite.mockResolvedValueOnce({ token: first, expiresAt: tokenExpiry }).mockResolvedValueOnce({ token: second, expiresAt: tokenExpiry });
  await render(<TeamScreen team={team} />);
  await fireEvent.press(await screen.findByRole('button', { name: 'INVITE' }));
  expect((await screen.findByText(first)).props.selectable).toBe(true);
  expect(screen.getByText('Expires: ' + new Date(tokenExpiry).toLocaleString())).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'DONE' }));
  expect(screen.queryByText(first, { includeHiddenElements: true })).toBeNull();
  expect(await screen.findByText('PENDING INVITES: 2')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'INVITE' }));
  expect(await screen.findByText(second)).toBeTruthy();
  expect(team.invite).toHaveBeenCalledTimes(2);
  await fireEvent(screen.getByTestId('invite-modal'), 'requestClose');
  expect(screen.queryByText(second, { includeHiddenElements: true })).toBeNull();
  expect(team.team).toHaveBeenCalledTimes(3);
});

test('admins cannot remove themselves; removal requires inline confirmation and renders returned snapshot', async () => {
  const team = actions();
  team.removeMember.mockResolvedValue({ ...admin, seats: { used: 1, limit: 5 }, members: admin.members.slice(0, 1) });
  await render(<TeamScreen team={team} />);
  const remove = await screen.findByRole('button', { name: 'Remove Teammate' });
  expect(screen.queryByRole('button', { name: 'Remove My phone' })).toBeNull();
  await fireEvent.press(remove);
  expect(screen.getByText('Remove Teammate from this team?')).toBeTruthy();
  expect(team.removeMember).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'CANCEL' }));
  expect(screen.queryByText('Remove Teammate from this team?')).toBeNull();
  await fireEvent.press(remove);
  await fireEvent.press(screen.getByRole('button', { name: 'CONFIRM REMOVE' }));
  expect(team.removeMember).toHaveBeenCalledWith('b'.repeat(24));
  expect(await screen.findByText('1 / 5')).toBeTruthy();
  expect(screen.queryByText('Teammate')).toBeNull();
});

test('server refusals display the actual reason in an alert', async () => {
  const team = actions();
  team.invite.mockRejectedValue(new TeamRequestError('Seat limit reached.'));
  await render(<TeamScreen team={team} />);
  await fireEvent.press(await screen.findByRole('button', { name: 'INVITE' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Seat limit reached.');
});

test('undefined actions show not connected', async () => {
  await render(<TeamScreen />);
  expect(screen.getByRole('alert')).toHaveTextContent('Not connected to the server.');
});

test('unexpected rejections do not expose internal messages and allow retry', async () => {
  const team = actions();
  team.team.mockRejectedValueOnce(new Error('Internal details'));
  await render(<TeamScreen team={team} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Not connected to the server.');
  expect(screen.queryByText('Internal details')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'REFRESH' }));
  await waitFor(() => expect(screen.getByText('2 / 5')).toBeTruthy());
  expect(screen.queryByRole('alert')).toBeNull();
});
