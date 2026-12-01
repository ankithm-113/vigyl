import { render, screen } from '@testing-library/react-native';
import { cancelAnimation, withRepeat, withTiming } from 'react-native-reanimated';
import type { ConnectionStatus } from '../stores/connectionStore';
import { StatusBadge } from './StatusBadge';


beforeEach(() => jest.clearAllMocks());

const cases: Array<[ConnectionStatus, string, string, string]> = [
  ['connected', 'LIVE', 'Connected', '#4eff91'],
  ['connecting', 'CONNECTING', 'Connecting', '#ffd24e'],
  ['reconnecting', 'RECONNECTING', 'Reconnecting', '#ffd24e'],
  ['unauthorized', 'UNAUTHORIZED', 'Unauthorized', '#ff4e4e'],
  ['idle', 'OFFLINE', 'Offline', '#444'],
];

test.each(cases)('%s has the correct label, colour and accessibility properties', async (status, label, accessibleLabel, color) => {
  await render(<StatusBadge status={status} />);
  expect(screen.getByText(label)).toHaveStyle({ color });
  const badge = screen.getByRole('text', { name: accessibleLabel });
  expect(badge).toHaveProp('accessibilityLabel', accessibleLabel);
  expect(badge).toHaveProp('accessibilityRole', 'text');
  expect(badge).toHaveProp('accessibilityLiveRegion', 'polite');
});

test('updates the spoken label when the connection state changes', async () => {
  const { rerender } = await render(<StatusBadge status="idle" />);
  expect(screen.getByRole('text', { name: 'Offline' })).toBeTruthy();
  await rerender(<StatusBadge status="connected" />);
  expect(screen.queryByLabelText('Offline')).toBeNull();
  expect(screen.getByRole('text', { name: 'Connected' })).toHaveProp('accessibilityLiveRegion', 'polite');
  expect(screen.getByText('LIVE')).toBeTruthy();
});

test('starts the slow pulse only when live and cancels it on disconnect', async () => {
  const { rerender } = await render(<StatusBadge status="connecting" />);
  expect(withRepeat).not.toHaveBeenCalled();
  await rerender(<StatusBadge status="connected" />);
  expect(withTiming).toHaveBeenCalledWith(0.3, { duration: 1200 });
  expect(withTiming).toHaveBeenCalledWith(1, { duration: 1200 });
  expect(withRepeat).toHaveBeenCalledTimes(1);
  jest.mocked(cancelAnimation).mockClear();
  await rerender(<StatusBadge status="reconnecting" />);
  expect(cancelAnimation).toHaveBeenCalledTimes(1);
  expect(withRepeat).toHaveBeenCalledTimes(1);
});
