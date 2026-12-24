/**
 * Push-to-talk (Month 14 feature 36), the logic without the native module.
 *
 * The rules (board X-14), each enforced here or in the button:
 * - Speech becomes text ON THE PHONE. Recognition requires the on-device
 *   recognizer (`requiresOnDeviceRecognition`, plus Android's
 *   EXTRA_PREFER_OFFLINE). A phone without one gets "voice unavailable"; there
 *   is no fallback to a network recognizer.
 * - No audio is kept or sent: `recordingOptions.persist` is false and no
 *   audio source or file is ever passed. Only the transcript leaves this module.
 * - The transcript only fills the command box. Nothing here sends a command,
 *   and nothing here can approve one: an approval is answered with a typed
 *   frame behind the biometric gate, never with words.
 * - The microphone is asked for on first use, after the app has said why.
 *
 * lib/expoSpeech.ts binds this to expo-speech-recognition.
 */

export interface SpeechPermission {
  granted: boolean;
  canAskAgain: boolean;
}

export interface VoiceRecognitionOptions {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  requiresOnDeviceRecognition: true;
  addsPunctuation: boolean;
  androidIntentOptions: { EXTRA_PREFER_OFFLINE: true };
  recordingOptions: { persist: false };
}

export interface SpeechResultEvent {
  isFinal: boolean;
  results: { transcript: string }[];
}

export interface SpeechErrorEvent {
  error: string;
  message?: string;
}

export interface Subscription {
  remove(): void;
}

/** The subset of expo-speech-recognition the voice input uses. */
export interface SpeechApi {
  isRecognitionAvailable(): boolean;
  supportsOnDeviceRecognition(): boolean;
  getPermissionsAsync(): Promise<SpeechPermission>;
  requestPermissionsAsync(): Promise<SpeechPermission>;
  start(options: VoiceRecognitionOptions): void;
  stop(): void;
  abort(): void;
  addListener(event: 'result', listener: (event: SpeechResultEvent) => void): Subscription;
  addListener(event: 'error', listener: (event: SpeechErrorEvent) => void): Subscription;
  addListener(event: 'end', listener: () => void): Subscription;
}

export const MAX_TRANSCRIPT_LENGTH = 500;

/** A press shorter than this is a tap: listening continues until the speech ends. */
export const HOLD_MS = 350;

export function recognitionOptions(lang = 'en-US'): VoiceRecognitionOptions {
  return {
    lang,
    interimResults: true,
    continuous: false,
    maxAlternatives: 1,
    requiresOnDeviceRecognition: true,
    addsPunctuation: false,
    androidIntentOptions: { EXTRA_PREFER_OFFLINE: true },
    recordingOptions: { persist: false },
  };
}

/** Plain text for the command box: no control characters, one line, bounded. */
export function cleanTranscript(text: unknown): string {
  if (typeof text !== 'string') return '';
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 32 || (code >= 127 && code < 160) || code === 0x2028 || code === 0x2029 ? ' ' : char;
  }
  return out.split(' ').filter(part => part.length > 0).join(' ').slice(0, MAX_TRANSCRIPT_LENGTH).trim();
}

/** Held long enough to be push-to-talk: releasing the button stops listening. */
export function stopsOnRelease(heldMs: number): boolean {
  return Number.isFinite(heldMs) && heldMs >= HOLD_MS;
}

export type VoiceStatus =
  | 'idle'
  | 'checking'
  /** The app explains why it wants the microphone before Android asks. */
  | 'needs_rationale'
  | 'listening'
  | 'unavailable'
  | 'blocked';

export interface VoiceSnapshot {
  status: VoiceStatus;
  /** Shown under the command bar; null when there is nothing to say. */
  message: string | null;
}

export const VOICE_MESSAGES = {
  unavailable: 'Voice needs on-device speech recognition, which this phone does not offer. Nothing was recorded.',
  blocked: 'Microphone access is off for Vigyl. Turn it on in Android settings to use voice.',
  noSpeech: 'Did not catch that. Hold the mic and speak again.',
  language: 'The offline speech pack for this language is not installed. Add it in Android speech settings.',
  failed: 'Voice stopped. Try again, or type the command.',
} as const;

export const MIC_RATIONALE =
  'Vigyl turns your speech into text on this phone and puts it in the command box. ' +
  'No audio is stored or sent. You read and edit the text, and nothing runs until you tap send. ' +
  'Approvals still need your fingerprint or passcode.';

export interface VoiceInputOptions {
  /** The command box text. Called with what was heard; never sends anything. */
  onTranscript(text: string, isFinal: boolean): void;
  onChange(snapshot: VoiceSnapshot): void;
  lang?: string;
}

export interface VoiceInput {
  /** The button went down: start, or ask for the microphone first. */
  press(): Promise<void>;
  /** The user read the rationale and agreed: Android's prompt, then listening. */
  grantAndStart(): Promise<void>;
  /** The user declined the rationale. Nothing was asked or recorded. */
  dismissRationale(): void;
  /** Stop listening and keep what was heard. */
  stop(): void;
  /** Stop listening, drop listeners (unmount, approval on screen). */
  cancel(): void;
  snapshot(): VoiceSnapshot;
}

function errorSnapshot(code: string): VoiceSnapshot {
  switch (code) {
    case 'aborted':
      return { status: 'idle', message: null };
    case 'no-speech':
    case 'speech-timeout':
      return { status: 'idle', message: VOICE_MESSAGES.noSpeech };
    case 'not-allowed':
      return { status: 'blocked', message: VOICE_MESSAGES.blocked };
    case 'language-not-supported':
      return { status: 'idle', message: VOICE_MESSAGES.language };
    case 'service-not-allowed':
    case 'network':
      // With on-device recognition required, either means it is not there.
      return { status: 'unavailable', message: VOICE_MESSAGES.unavailable };
    default:
      return { status: 'idle', message: VOICE_MESSAGES.failed };
  }
}

export function createVoiceInput(api: SpeechApi | null, options: VoiceInputOptions): VoiceInput {
  let state: VoiceSnapshot = { status: 'idle', message: null };
  let subscriptions: Subscription[] = [];
  // Each listening session has a token; events from an older one are ignored.
  let session = 0;

  const emit = (next: VoiceSnapshot) => {
    state = next;
    options.onChange(state);
  };

  function unsubscribe(): void {
    for (const subscription of subscriptions) {
      try {
        subscription.remove();
      } catch {
        // a native listener that is already gone
      }
    }
    subscriptions = [];
  }

  function available(): boolean {
    if (!api) return false;
    try {
      return api.isRecognitionAvailable() && api.supportsOnDeviceRecognition();
    } catch {
      return false;
    }
  }

  function begin(): void {
    if (!api) return;
    unsubscribe();
    const mine = ++session;
    const current = () => mine === session;
    subscriptions = [
      api.addListener('result', (event) => {
        if (!current()) return;
        const text = cleanTranscript(event?.results?.[0]?.transcript);
        if (text) options.onTranscript(text, event.isFinal === true);
      }),
      api.addListener('error', (event) => {
        if (!current()) return;
        emit(errorSnapshot(typeof event?.error === 'string' ? event.error : 'unknown'));
      }),
      api.addListener('end', () => {
        if (!current()) return;
        unsubscribe();
        session++;
        if (state.status === 'listening') emit({ status: 'idle', message: null });
      }),
    ];
    try {
      api.start(recognitionOptions(options.lang));
      emit({ status: 'listening', message: null });
    } catch {
      unsubscribe();
      session++;
      emit({ status: 'idle', message: VOICE_MESSAGES.failed });
    }
  }

  async function press(): Promise<void> {
    if (state.status === 'listening') {
      stop();
      return;
    }
    if (state.status === 'checking' || state.status === 'needs_rationale') return;
    if (!available()) {
      emit({ status: 'unavailable', message: VOICE_MESSAGES.unavailable });
      return;
    }
    emit({ status: 'checking', message: null });
    let permission: SpeechPermission;
    try {
      permission = await api!.getPermissionsAsync();
    } catch {
      emit({ status: 'idle', message: VOICE_MESSAGES.failed });
      return;
    }
    if (permission.granted) begin();
    else if (permission.canAskAgain) emit({ status: 'needs_rationale', message: null });
    else emit({ status: 'blocked', message: VOICE_MESSAGES.blocked });
  }

  async function grantAndStart(): Promise<void> {
    if (state.status !== 'needs_rationale' || !api) return;
    emit({ status: 'checking', message: null });
    let permission: SpeechPermission;
    try {
      permission = await api.requestPermissionsAsync();
    } catch {
      emit({ status: 'idle', message: VOICE_MESSAGES.failed });
      return;
    }
    if (permission.granted) begin();
    else emit({ status: 'blocked', message: VOICE_MESSAGES.blocked });
  }

  function stop(): void {
    if (state.status !== 'listening' || !api) return;
    try {
      // The final result still arrives, then "end".
      api.stop();
    } catch {
      cancel();
    }
  }

  function cancel(): void {
    const wasListening = state.status === 'listening';
    session++;
    unsubscribe();
    if (wasListening && api) {
      try {
        api.abort();
      } catch {
        // nothing to abort
      }
    }
    if (state.status === 'listening' || state.status === 'checking' || state.status === 'needs_rationale') {
      emit({ status: 'idle', message: null });
    }
  }

  return {
    press,
    grantAndStart,
    dismissRationale: () => {
      if (state.status === 'needs_rationale') emit({ status: 'idle', message: null });
    },
    stop,
    cancel,
    snapshot: () => state,
  };
}
