import type { SpeechApi } from './voice';

/**
 * expo-speech-recognition, bound to the voice input's interface.
 *
 * Loaded lazily: the native module exists only in a build that includes it
 * (the EAS APK). In Expo Go, or an older build, requiring it throws, and voice
 * then reports itself unavailable instead of crashing the app at startup.
 */
let cached: SpeechApi | null | undefined;

export function speechApi(): SpeechApi | null {
  if (cached !== undefined) return cached;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ExpoSpeechRecognitionModule } = require('expo-speech-recognition') as typeof import('expo-speech-recognition');
    cached = ExpoSpeechRecognitionModule as unknown as SpeechApi;
  } catch {
    cached = null;
  }
  return cached;
}
