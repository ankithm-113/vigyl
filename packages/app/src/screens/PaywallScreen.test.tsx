import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Linking } from 'react-native';
import { LICENSE_HINT, type BillingStatus } from '../lib/billing';
import { PaywallScreen } from './PaywallScreen';

const refusal: BillingStatus = {
  message: 'Your free commands are used up this month.',
  plan: 'free', used: 100, limit: 100,
  upgradeUrl: 'https://vigyl.example/pricing',
  checkoutUrl: 'https://billing.example/checkout',
};
const checkoutPage = 'https://checkout.example/session';
let post: jest.SpiedFunction<typeof fetch>;
const openUrl = jest.fn().mockResolvedValue(undefined);

beforeEach(() => {
  openUrl.mockClear();
  post = jest.spyOn(global, 'fetch').mockResolvedValue(response(checkoutPage));
});

afterEach(() => {
  jest.restoreAllMocks();
});

function response(url: string): Response {
  return { ok: true, status: 200, json: async () => ({ url }) } as Response;
}

async function enterEmail(value = 'person@example.com') {
  await fireEvent.changeText(screen.getByLabelText('EMAIL'), value);
}

async function upgrade() {
  await fireEvent.press(screen.getByRole('button', { name: 'UPGRADE' }));
}

test('refusal shows the message, usage, current free tier, enforced features only, and selectable licence hint', async () => {
  await render(<PaywallScreen status={refusal} openUrl={openUrl} />);
  expect(screen.getByRole('header', { name: 'UPGRADE VIGYL' })).toBeTruthy();
  expect(screen.getByRole('alert')).toHaveTextContent(refusal.message!);
  expect(screen.getByText('100 / 100 commands this month')).toBeTruthy();
  for (const label of ['FREE', 'PRO', 'TEAM', '100 commands a month', '1 seat', 'Seats on your licence', 'Up to 10 seats', 'Team invites']) {
    expect(screen.getByText(label)).toBeTruthy();
  }
  expect(screen.getAllByText('Unlimited commands')).toHaveLength(2);
  expect(screen.getByText('CURRENT')).toBeTruthy();
  expect(screen.queryByRole('radio', { name: /^FREE/ })).toBeNull();
  expect(screen.getByRole('radio', { name: /^PRO/ })).toHaveProp('accessibilityState', expect.objectContaining({ checked: true }));
  expect(screen.queryByText(/[$]|per seat|per month|seat.mo|USD/i)).toBeNull();
  expect(screen.getByText(LICENSE_HINT)).toHaveProp('selectable', true);
  expect(screen.getByLabelText('EMAIL').props).toMatchObject({
    keyboardType: 'email-address', autoCapitalize: 'none', autoCorrect: false,
    autoComplete: 'email', textContentType: 'emailAddress',
  });
});

test('invalid email shows an inline alert and never posts or opens a page', async () => {
  await render(<PaywallScreen status={refusal} openUrl={openUrl} />);
  await enterEmail('not-an-email');
  await upgrade();
  expect(screen.getByText('Enter a valid email address.')).toHaveProp('accessibilityRole', 'alert');
  expect(post).not.toHaveBeenCalled();
  expect(openUrl).not.toHaveBeenCalled();
});

test('selected TEAM checkout posts the email in the body only and opens the returned https page', async () => {
  await render(<PaywallScreen status={refusal} openUrl={openUrl} />);
  await fireEvent.press(screen.getByRole('radio', { name: /^TEAM/ }));
  expect(screen.getByRole('radio', { name: /^TEAM/ })).toHaveProp('accessibilityState', expect.objectContaining({ checked: true }));
  await enterEmail(' person@example.com ');
  await upgrade();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(refusal.checkoutUrl, expect.objectContaining({
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ plan: 'team', email: 'person@example.com' }),
  }));
  await waitFor(() => expect(openUrl).toHaveBeenCalledWith(checkoutPage));
});

test.each(['http://checkout.example/session', 'javascript:alert(1)'])('rejects returned checkout link %s', async url => {
  post.mockResolvedValueOnce(response(url));
  await render(<PaywallScreen status={refusal} openUrl={openUrl} />);
  await enterEmail();
  await upgrade();
  expect(await screen.findByText('The billing server sent an unsafe checkout link. Nothing was opened.')).toHaveProp('accessibilityRole', 'alert');
  expect(openUrl).not.toHaveBeenCalled();
});

test('SEE PRICES opens the supplied upgrade page; an unsafe pricing link displays a warning', async () => {
  const { rerender } = await render(<PaywallScreen status={refusal} openUrl={openUrl} />);
  await fireEvent.press(screen.getByRole('button', { name: 'SEE PRICES' }));
  expect(openUrl).toHaveBeenCalledWith(refusal.upgradeUrl);
  await rerender(<PaywallScreen status={{ ...refusal, upgradeUrl: 'http://vigyl.example/pricing' }} openUrl={openUrl} />);
  await fireEvent.press(screen.getByRole('button', { name: 'SEE PRICES' }));
  expect(await screen.findByText('Could not open the pricing page.')).toHaveProp('accessibilityRole', 'alert');
  expect(openUrl).toHaveBeenCalledTimes(1);
});

test('without a status, loads billing and displays the unlimited current paid plan', async () => {
  let resolve!: (status: BillingStatus) => void;
  const billing = { billing: jest.fn(() => new Promise<BillingStatus>(done => { resolve = done; })) };
  await render(<PaywallScreen billing={billing} />);
  expect(screen.getByText('LOADING...')).toBeTruthy();
  expect(screen.getByText(LICENSE_HINT)).toBeTruthy();
  expect(billing.billing).toHaveBeenCalledTimes(1);
  await act(async () => resolve({ ...refusal, message: undefined, plan: 'pro', limit: null }));
  expect(screen.getByText('Plans')).toBeTruthy();
  expect(screen.getAllByText('Unlimited commands')).toHaveLength(3);
  expect(screen.getByRole('radio', { name: /^PRO, current plan/ })).toHaveTextContent(/CURRENT/);
  expect(screen.getByText('100 commands a month')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'UPGRADE' })).toBeEnabled();
});

test.each([undefined, { billing: jest.fn().mockRejectedValue(new Error('Offline')) }])('shows tiers and licence hint without usable billing', async billing => {
  await render(<PaywallScreen billing={billing} />);
  expect(await screen.findByText('Connect to a server to upgrade.')).toHaveProp('accessibilityRole', 'alert');
  for (const label of ['FREE', 'PRO', 'TEAM', LICENSE_HINT]) expect(screen.getByText(label)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'UPGRADE' })).toBeNull();
  expect(screen.queryByLabelText('EMAIL')).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

test.each([{ plan: 'free', label: 'CONTINUE ON FREE' }, { plan: 'team', label: 'CLOSE' }] as const)('dismisses the $plan paywall', async ({ plan, label }) => {
  const onDismiss = jest.fn();
  await render(<PaywallScreen status={{ ...refusal, plan }} onDismiss={onDismiss} />);
  await fireEvent.press(screen.getByRole('button', { name: label }));
  expect(onDismiss).toHaveBeenCalledTimes(1);
});

test('only one checkout is submitted while the first is pending', async () => {
  let resolve!: (value: Response) => void;
  post.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }));
  await render(<PaywallScreen status={refusal} openUrl={openUrl} />);
  await enterEmail();
  await upgrade();
  expect(screen.getByRole('button', { name: 'UPGRADE' })).toBeDisabled();
  await upgrade();
  expect(post).toHaveBeenCalledTimes(1);
  await act(async () => resolve(response(checkoutPage)));
  expect(openUrl).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'UPGRADE' })).toBeEnabled();
});

test('unmount discards pending checkout results and clears the email and message on reopening', async () => {
  let resolve!: (value: Response) => void;
  post.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }));
  const { unmount } = await render(<PaywallScreen status={refusal} openUrl={openUrl} />);
  await enterEmail('bad');
  await upgrade();
  expect(screen.getByText('Enter a valid email address.')).toBeTruthy();
  await enterEmail();
  await upgrade();
  await unmount();
  await act(async () => resolve(response(checkoutPage)));
  expect(openUrl).not.toHaveBeenCalled();
  await render(<PaywallScreen status={refusal} openUrl={openUrl} />);
  expect(screen.getByLabelText('EMAIL')).toHaveProp('value', '');
  expect(screen.queryByText('Enter a valid email address.')).toBeNull();
});

test('without openUrl the real Linking.openURL is called as a method (it uses this)', async () => {
  const seen: unknown[] = [];
  const spy = jest.spyOn(Linking, 'openURL').mockImplementation(function (this: unknown, url: string) {
    // React Native's openURL starts with this._validateURL(url).
    if (this !== Linking) return Promise.reject(new TypeError('unbound'));
    seen.push(url);
    return Promise.resolve();
  });
  try {
    await render(<PaywallScreen status={refusal} />);
    await fireEvent.press(screen.getByRole('button', { name: 'SEE PRICES' }));
    await waitFor(() => expect(seen).toEqual([refusal.upgradeUrl]));
    expect(screen.queryByText('Could not open the pricing page.')).toBeNull();
  } finally {
    spy.mockRestore();
  }
});
