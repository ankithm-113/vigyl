/**
 * Content-Security-Policy for a static site with no third-party anything.
 *
 * script-src needs 'unsafe-inline': the App Router streams the React Server
 * Component payload into the HTML as inline <script> tags
 * (self.__next_f.push), and a statically rendered page cannot carry a
 * per-request nonce. The alternative is a nonce set in a proxy, which makes
 * every request dynamic; for pages with no third-party scripts and no
 * cookies, that is cost without a matching gain.
 *
 * 'unsafe-eval' is only added under `next dev`, where React uses eval to
 * rebuild call stacks. Production never sends it.
 *
 * The billing origin is the only other host the site talks to: /activate
 * fetches its licence check (connect-src) and /checkout posts its form to it
 * (form-action).
 *
 * form-action also names Stripe Checkout. Chrome applies form-action to every
 * redirect a form submission follows, so the billing server's 303 to
 * checkout.stripe.com is blocked unless Stripe is listed too (checked in
 * headless Chrome: the POST is refused with a form-action violation, and goes
 * through once the redirect target is allowed). Stripe-hosted Checkout
 * sessions live on this origin unless a custom domain is set up in Stripe.
 */
export const STRIPE_CHECKOUT_ORIGIN = 'https://checkout.stripe.com';

export function buildCsp(options: { billingOrigin: string; dev: boolean }): string {
  const { billingOrigin, dev } = options;
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self' ${billingOrigin}`,
    "object-src 'none'",
    "base-uri 'self'",
    `form-action 'self' ${billingOrigin} ${STRIPE_CHECKOUT_ORIGIN}`,
    "frame-ancestors 'none'",
  ].join('; ');
}
