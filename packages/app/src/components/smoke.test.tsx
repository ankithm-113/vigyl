import { Text } from 'react-native';
import { render, screen } from '@testing-library/react-native';

test('renders a React Native component', async () => {
  await render(<Text>VIGYL</Text>);
  expect(screen.getByText('VIGYL')).toBeTruthy();
});
