import { fireEvent, render, screen } from '@testing-library/react-native';
import { CommandBar } from './CommandBar';

test('send button trims the input and clears it after sending', async () => {
  const onSend = jest.fn();
  await render(<CommandBar onSend={onSend} />);
  await fireEvent.changeText(screen.getByLabelText('Command input'), '  build project  ');
  await fireEvent.press(screen.getByRole('button', { name: 'Send command' }));
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(onSend).toHaveBeenCalledWith('build project');
  expect(screen.getByLabelText('Command input')).toHaveProp('value', '');
});

test('keyboard submission also trims and clears the input', async () => {
  const onSend = jest.fn();
  await render(<CommandBar onSend={onSend} />);
  await fireEvent.changeText(screen.getByLabelText('Command input'), '  check status  ');
  await fireEvent(screen.getByLabelText('Command input'), 'submitEditing');
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(onSend).toHaveBeenCalledWith('check status');
  expect(screen.getByLabelText('Command input')).toHaveProp('value', '');
});

test.each(['', '   '])('ignores empty input (%p) on both submission paths', async (text) => {
  const onSend = jest.fn();
  await render(<CommandBar onSend={onSend} />);
  await fireEvent.changeText(screen.getByLabelText('Command input'), text);
  await fireEvent.press(screen.getByRole('button', { name: 'Send command' }));
  await fireEvent(screen.getByLabelText('Command input'), 'submitEditing');
  expect(onSend).not.toHaveBeenCalled();
});

test('disabling the bar prevents sending even with a draft', async () => {
  const onSend = jest.fn();
  const { rerender } = await render(<CommandBar onSend={onSend} />);
  await fireEvent.changeText(screen.getByLabelText('Command input'), 'build project');
  await rerender(<CommandBar onSend={onSend} disabled />);
  const input = screen.getByLabelText('Command input');
  const button = screen.getByRole('button', { name: 'Send command' });
  expect(input).toBeDisabled();
  expect(input).toHaveProp('editable', false);
  expect(button).toBeDisabled();
  await fireEvent.press(button);
  await fireEvent(input, 'submitEditing');
  expect(onSend).not.toHaveBeenCalled();
  expect(input).toHaveProp('value', 'build project');
});
