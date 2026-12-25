/**
 * Text to speech for the voice agent (part 3 feature 161), bound to
 * expo-speech. Loaded lazily like expoSpeech.ts: in Expo Go or a build
 * without the native module, speaking does nothing instead of crashing.
 *
 * Only text goes in; nothing is recorded. Reading out loud is a choice the
 * user makes in settings (voiceAgent, off by default).
 */
export interface TtsApi {
  speak(text: string, options?: { language?: string; rate?: number }): void;
  stop(): Promise<void> | void;
}

let cached: TtsApi | null | undefined;

export function ttsApi(): TtsApi | null {
  if (cached !== undefined) return cached;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Speech = require('expo-speech') as TtsApi;
    cached = typeof Speech.speak === 'function' ? Speech : null;
  } catch {
    cached = null;
  }
  return cached;
}

export function speak(text: string, api: TtsApi | null = ttsApi()): void {
  if (api === null || text === '') return;
  try {
    void api.stop();
    api.speak(text, { language: 'en-US', rate: 1.0 });
  } catch {
    // speech is a convenience; never fail a turn over it
  }
}
