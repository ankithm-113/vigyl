import * as Crypto from 'expo-crypto';
import type { RandomBytes } from './auth';

/**
 * The device's secure random source for nonces.
 *
 * Kept apart from `auth.ts` because expo-crypto is a native module: `auth.ts`
 * stays pure and testable under Node, and this is the only file that needs the
 * phone. `Math.random` is not acceptable here: a predictable nonce lets a
 * captured handshake be replayed with a guessed successor.
 */
export const secureRandomBytes: RandomBytes = (length) => Crypto.getRandomBytes(length);
