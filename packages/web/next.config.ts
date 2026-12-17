import path from 'node:path';
import type { NextConfig } from 'next';
import { billingOrigin } from './lib/config';

const isDev = process.env.NODE_ENV === 'development';

/**
 * Content-Security-Policy for a static page with no third-party anything.
 *
 * script-src needs 'unsafe-inline': the App Router streams the React Server
 * Component payload into the HTML as inline <script> tags
 * (self.__next_f.push), and a statically rendered page cannot carry a
 * per-request nonce. The alternative is a nonce set in a proxy, which makes
 * every request dynamic; for a page with no user input, no third-party
 * scripts and no cookies, that is cost without a matching gain.
 *
 * 'unsafe-eval' is only added under `next dev`, where React uses eval to
 * rebuild call stacks. Production never sends it.
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  `form-action 'self' ${billingOrigin()}`,
  "frame-ancestors 'none'",
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: csp },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // The monorepo root holds the lockfile; without this Next may pick a
  // lockfile further up the directory tree and warn.
  turbopack: { root: path.join(__dirname, '..', '..') },
  outputFileTracingRoot: path.join(__dirname, '..', '..'),
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
