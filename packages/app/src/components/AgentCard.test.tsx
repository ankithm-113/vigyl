import { render, screen } from '@testing-library/react-native';
import { cancelAnimation, withRepeat, withSequence, withTiming } from 'react-native-reanimated';
import { AgentCard, type AgentCardProps } from './AgentCard';

const idle: AgentCardProps = {
  name: 'SUPERVISOR',
  description: 'Intent parsing · Command routing',
  state: 'idle',
  stateLabel: 'Waiting for command',
  isActive: false,
  connected: true,
};

const active: AgentCardProps = {
  ...idle,
  state: 'parsing',
  stateLabel: 'Parsing natural language...',
  isActive: true,
};

beforeEach(() => jest.clearAllMocks());

test('renders the name, description and idle state with an accessible label', async () => {
  await render(<AgentCard {...idle} />);
  expect(screen.getByText(idle.name)).toBeTruthy();
  expect(screen.getByText(idle.description)).toHaveStyle({ color: '#444', fontFamily: 'SpaceMono' });
  expect(screen.getByText(idle.stateLabel)).toHaveStyle({ color: '#333' });
  expect(screen.getByLabelText('SUPERVISOR: Waiting for command')).toHaveStyle({
    backgroundColor: '#0a0a0a', borderColor: '#1a1a1a',
  });
  expect(screen.getByTestId('agent-indicator')).toHaveStyle({
    backgroundColor: '#2a2a2a', width: 8, height: 8, opacity: 1,
  });
});

test('styles the active dot, card and state differently', async () => {
  await render(<AgentCard {...active} />);
  expect(screen.getByTestId('agent-indicator')).toHaveStyle({ backgroundColor: '#fff' });
  expect(screen.getByText(active.stateLabel)).toHaveStyle({ color: '#888' });
  expect(screen.getByLabelText('SUPERVISOR: Parsing natural language...')).toHaveStyle({
    backgroundColor: '#0d0d0d', borderColor: '#2a2a2a',
  });
});

test('shows not connected rather than stale activity while offline', async () => {
  await render(<AgentCard {...active} connected={false} />);
  expect(screen.getByText('Not connected')).toBeTruthy();
  expect(screen.getByLabelText('SUPERVISOR: not connected')).toBeTruthy();
  expect(screen.queryByText(active.stateLabel)).toBeNull();
  expect(screen.getByTestId('agent-indicator')).toHaveStyle({ backgroundColor: '#2a2a2a' });
  expect(withRepeat).not.toHaveBeenCalled();
});

test('starts the pulse on activity, cancels it on idle and cancels it on unmount', async () => {
  const { rerender, unmount } = await render(<AgentCard {...idle} />);
  expect(withRepeat).not.toHaveBeenCalled();

  await rerender(<AgentCard {...active} />);
  expect(withTiming).toHaveBeenCalledWith(0.4, { duration: 600 });
  expect(withTiming).toHaveBeenCalledWith(1, { duration: 600 });
  expect(withSequence).toHaveBeenCalledTimes(1);
  expect(withRepeat).toHaveBeenCalledTimes(1);
  expect(withRepeat).toHaveBeenCalledWith(expect.anything(), -1, true);

  jest.mocked(cancelAnimation).mockClear();
  await rerender(<AgentCard {...idle} />);
  expect(cancelAnimation).toHaveBeenCalledTimes(1);
  expect(withRepeat).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('agent-indicator')).toHaveStyle({ opacity: 1 });

  await rerender(<AgentCard {...active} />);
  expect(withRepeat).toHaveBeenCalledTimes(2);
  jest.mocked(cancelAnimation).mockClear();
  await unmount();
  expect(cancelAnimation).toHaveBeenCalledTimes(1);
});
