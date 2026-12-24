import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { useSettingsStore } from '../stores/settingsStore';
import { SettingsScreen } from './SettingsScreen';

beforeEach(() => {
  useSettingsStore.setState({ ...useSettingsStore.getInitialState(), loaded: true });
});

test('defaults: voice on, the status notification and widget data off', async () => {
  await render(<SettingsScreen />);
  expect(screen.getByLabelText('Voice commands').props.value).toBe(true);
  expect(screen.getByLabelText('Status notification').props.value).toBe(false);
  expect(screen.getByLabelText('Home-screen widget data').props.value).toBe(false);
  expect(screen.getByText(/a watch alone can never approve/)).toBeTruthy();
});

test('each switch changes its own setting', async () => {
  await render(<SettingsScreen />);
  await fireEvent(screen.getByLabelText('Home-screen widget data'), 'valueChange', true);
  await waitFor(() => expect(useSettingsStore.getState().widgetData).toBe(true));
  expect(useSettingsStore.getState().statusNotification).toBe(false);
  await fireEvent(screen.getByLabelText('Voice commands'), 'valueChange', false);
  await waitFor(() => expect(useSettingsStore.getState().voice).toBe(false));
  expect(screen.getByLabelText('Home-screen widget data').props.value).toBe(true);
});

test('the switches wait for the saved settings', async () => {
  useSettingsStore.setState({ loaded: false });
  await render(<SettingsScreen />);
  expect(screen.getByLabelText('Status notification').props.disabled).toBe(true);
});
