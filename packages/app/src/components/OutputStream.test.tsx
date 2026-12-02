import { fireEvent, render, screen } from '@testing-library/react-native';
import type { CommandEntry } from '../stores/commandStore';
import { OutputStream } from './OutputStream';

const entry: CommandEntry = {
  id: 'request-1',
  text: 'build project',
  output: [],
  status: 'pending',
  timestamp: new Date(2026, 11, 1, 12, 34),
};

const cases: Array<[CommandEntry['status'], string, string, string]> = [
  ['pending', '○', 'Pending', '#555'],
  ['streaming', '●', 'Streaming', '#888'],
  ['success', '✓', 'Success', '#4eff91'],
  ['error', '✗', 'Error', '#ff4e4e'],
  ['awaiting_approval', '?', 'Waiting for approval', '#ffd24e'],
  ['denied', '⊘', 'Denied', '#ff914e'],
];

test.each(cases)('%s has the correct icon, accessible label and colour', async (status, icon, label, color) => {
  await render(<OutputStream entry={{ ...entry, status }} />);
  expect(screen.getByText(icon)).toHaveStyle({ color });
  expect(screen.getByLabelText(label)).toBeTruthy();
});

test('shows the denial instead of a success tick', async () => {
  await render(<OutputStream entry={{ ...entry, status: 'denied', message: 'Denied.' }} />);
  expect(screen.queryByText('✓')).toBeNull();
  expect(screen.getByText('Denied.')).toBeTruthy();
});

test('shows that a command is waiting for approval', async () => {
  await render(<OutputStream entry={{ ...entry, status: 'awaiting_approval' }} />);
  expect(screen.getByText('Waiting for approval')).toBeTruthy();
});

test('shows the command, timestamp, last eight lines, and final error message', async () => {
  const output = Array.from({ length: 10 }, (_, i) => 'output line ' + (i + 1));
  await render(<OutputStream entry={{ ...entry, status: 'error', output, message: 'Build failed.' }} />);
  expect(screen.getByText(entry.text)).toBeTruthy();
  expect(screen.getByText(entry.timestamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))).toBeTruthy();
  expect(screen.queryByText(output[0]!)).toBeNull();
  expect(screen.queryByText(output[1]!)).toBeNull();
  for (const line of output.slice(-8)) {
    expect(screen.getByText(line)).toBeTruthy();
  }
  expect(screen.getByText('Build failed.')).toBeTruthy();
});

test('renders terminal output before the summary and can expand the retained lines', async () => {
  const output = ['Directory', ...Array.from({ length: 10 }, (_, i) => 'file-' + i + '.txt')];
  await render(<OutputStream entry={{ ...entry, status: 'success', output, message: 'Files listed.' }} />);
  expect(screen.getByText('file-9.txt')).toHaveStyle({ fontFamily: 'SpaceMono' });
  expect(screen.queryByText('Directory')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Show all 11 lines' }));
  for (const line of output) expect(screen.getByText(line)).toBeTruthy();
  expect(screen.getByText('Files listed.')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Show last 8 lines' }));
  expect(screen.queryByText('Directory')).toBeNull();
});
