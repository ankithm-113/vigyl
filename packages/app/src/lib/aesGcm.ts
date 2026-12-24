import { AESEncryptionKey, AESSealedData, aesDecryptAsync, aesEncryptAsync } from 'expo-crypto';
import type { Aead } from './e2e';

/**
 * AES-256-GCM on the phone, through expo-crypto (already a dependency; its
 * AES API is native on Android and iOS). Kept apart from e2e.ts, like
 * random.ts, so the envelope logic stays testable under Node.
 */
export const expoAead: Aead = {
  async seal(key, nonce, plaintext, aad) {
    const k = await AESEncryptionKey.import(key);
    const sealed = await aesEncryptAsync(plaintext, k, { nonce: { bytes: nonce }, additionalData: aad, tagLength: 16 });
    return sealed.ciphertext({ includeTag: true });
  },
  async open(key, nonce, sealed, aad) {
    const k = await AESEncryptionKey.import(key);
    const data = AESSealedData.fromParts(nonce, sealed, 16);
    return aesDecryptAsync(data, k, { additionalData: aad });
  },
};
