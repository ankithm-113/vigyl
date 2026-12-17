/**
 * The one place the site reads its environment.
 *
 * NEXT_PUBLIC_BILLING_URL points the plans section at the billing server's
 * pricing page. It is written into links on a public page, so anything that is
 * not a plain https origin (http, javascript:, a URL carrying credentials,
 * garbage) falls back to the default instead of being rendered.
 */
export const DEFAULT_BILLING_URL = 'https://billing.vigyl.dev';

export function resolveBillingUrl(raw: string | undefined | null): string {
  const value = (raw ?? '').trim();
  if (value === '') return DEFAULT_BILLING_URL;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return DEFAULT_BILLING_URL;
  }

  if (url.protocol !== 'https:') return DEFAULT_BILLING_URL;
  if (url.username !== '' || url.password !== '') return DEFAULT_BILLING_URL;
  if (url.hostname === '') return DEFAULT_BILLING_URL;
  // A query or fragment would end up in the middle of the pricing link.
  if (url.search !== '' || url.hash !== '') return DEFAULT_BILLING_URL;

  let base = url.origin + url.pathname;
  while (base.endsWith('/')) base = base.slice(0, -1);
  return base;
}

/**
 * The validated billing base: https, no credentials, no trailing slash.
 * Read with the literal `process.env.NEXT_PUBLIC_BILLING_URL` so Next inlines
 * it at build time.
 */
export function billingBaseUrl(): string {
  return resolveBillingUrl(process.env.NEXT_PUBLIC_BILLING_URL);
}

/** A page on the billing server. `path` must start with "/". */
export function billingUrl(path: string, base: string = billingBaseUrl()): string {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error(`billingUrl: path must start with a single "/", got ${JSON.stringify(path)}`);
  }
  return `${base}${path}`;
}

/** The billing server's origin, for the CSP form-action directive. */
export function billingOrigin(base: string = billingBaseUrl()): string {
  return new URL(base).origin;
}
