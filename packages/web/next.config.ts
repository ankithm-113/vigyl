import path from 'node:path';
import type { NextConfig } from 'next';
import { billingOrigin } from './lib/config';
import { buildCsp } from './lib/csp';

// The policy itself is built and tested in lib/csp.ts.
const csp = buildCsp({ billingOrigin: billingOrigin(), dev: process.env.NODE_ENV === 'development' });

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
  output: 'export',
  trailingSlash: true,
  // Production is served by Netlify. Keep the same policy in development.
  headers: process.env.NODE_ENV === 'development'
    ? async () => [{ source: '/:path*', headers: securityHeaders }]
    : undefined,
};

export default nextConfig;
