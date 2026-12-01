import * as LocalAuthentication from 'expo-local-authentication';
import { confirmApproval, type GateResult, type LocalAuthApi } from '../lib/biometricGate';

/**
 * The guide's requireBiometric, bound to expo-local-authentication. The
 * decisions (biometrics with passcode fallback, no lock means no prompt,
 * anything unexpected fails closed) live in lib/biometricGate.ts, where they
 * are tested without a phone.
 *
 * Face ID cannot be exercised in Expo Go on iOS; it needs a development build
 * (on the month-end test plan).
 */
export function requireBiometric(promptMessage: string): Promise<GateResult> {
  return confirmApproval(LocalAuthentication as unknown as LocalAuthApi, promptMessage);
}

/** For components: the confirm function, injectable in tests. */
export function useBiometric(): (promptMessage: string) => Promise<GateResult> {
  return requireBiometric;
}
