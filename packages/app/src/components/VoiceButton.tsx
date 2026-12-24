import { useEffect, useRef, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { speechApi } from '../lib/expoSpeech';
import {
  MIC_RATIONALE, createVoiceInput, stopsOnRelease,
  type SpeechApi, type VoiceInput, type VoiceSnapshot,
} from '../lib/voice';

interface Props {
  /** Fills the command box. The button never sends: the user taps send. */
  onTranscript(text: string): void;
  /** While disabled (disconnected, or an approval on screen) listening stops. */
  disabled?: boolean;
  /** The speech module; injectable for tests. */
  getApi?: () => SpeechApi | null;
  /** Clock for the hold-to-talk timing; injectable for tests. */
  now?: () => number;
  /** A line to show near the command bar (permission off, nothing heard), or null. */
  onMessage?(message: string | null): void;
}

/**
 * Push-to-talk (Month 14 feature 36). Hold it and speak, release to stop; a
 * short tap listens until you stop speaking. What was heard goes into the
 * command box, where it can be read and edited, and is sent only by the send
 * button. Destructive commands still need the biometric approval; nothing
 * here can approve anything.
 */
export function VoiceButton({ onTranscript, disabled = false, getApi = speechApi, now = Date.now, onMessage }: Props) {
  const [snapshot, setSnapshot] = useState<VoiceSnapshot>({ status: 'idle', message: null });
  const input = useRef<VoiceInput | null>(null);
  const pressedAt = useRef<number | null>(null);
  const latest = useRef(onTranscript);
  latest.current = onTranscript;
  const report = useRef(onMessage);
  report.current = onMessage;

  // Created on first use, so the native module is not touched until then.
  const voice = (): VoiceInput => {
    input.current ??= createVoiceInput(getApi(), {
      onTranscript: text => latest.current(text),
      onChange: setSnapshot,
    });
    return input.current;
  };

  useEffect(() => () => input.current?.cancel(), []);
  useEffect(() => {
    report.current?.(snapshot.message);
  }, [snapshot.message]);
  useEffect(() => {
    if (disabled) input.current?.cancel();
  }, [disabled]);

  const listening = snapshot.status === 'listening';

  return (
    <>
      <Pressable
        style={[styles.button, listening && styles.listening, disabled && styles.disabled]}
        accessibilityRole="button"
        accessibilityLabel={listening ? 'Stop listening' : 'Hold to talk'}
        accessibilityHint="Speech becomes text in the command box. Nothing is sent until you tap send."
        accessibilityState={{ disabled, busy: snapshot.status === 'checking' }}
        disabled={disabled}
        onPressIn={() => {
          if (disabled) return;
          pressedAt.current = now();
          void voice().press();
        }}
        onPressOut={() => {
          const held = pressedAt.current === null ? 0 : now() - pressedAt.current;
          pressedAt.current = null;
          if (stopsOnRelease(held)) input.current?.stop();
        }}
      >
        <Text style={[styles.label, listening && styles.labelListening]}>{listening ? 'REC' : 'MIC'}</Text>
      </Pressable>

      {snapshot.status === 'needs_rationale' && (
        <Modal transparent animationType="fade" onRequestClose={() => voice().dismissRationale()}>
          <View style={styles.overlay}>
            <View style={styles.sheet} accessibilityViewIsModal>
              <Text style={styles.sheetTitle}>USE THE MICROPHONE?</Text>
              <Text style={styles.sheetText}>{MIC_RATIONALE}</Text>
              <View style={styles.sheetButtons}>
                <Pressable
                  style={[styles.sheetButton, styles.secondary]}
                  accessibilityRole="button"
                  accessibilityLabel="Not now"
                  onPress={() => voice().dismissRationale()}
                >
                  <Text style={styles.secondaryText}>NOT NOW</Text>
                </Pressable>
                <Pressable
                  style={[styles.sheetButton, styles.primary]}
                  accessibilityRole="button"
                  accessibilityLabel="Continue"
                  onPress={() => { void voice().grantAndStart(); }}
                >
                  <Text style={styles.primaryText}>CONTINUE</Text>
                </Pressable>
              </View>
            </View>
          </View>
        </Modal>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  button: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#333',
    minWidth: 44,
    minHeight: 32,
    paddingHorizontal: 8,
    marginLeft: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  listening: { borderColor: '#ff4e4e', backgroundColor: '#2a0d0d' },
  disabled: { opacity: 0.4 },
  label: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 11 },
  labelListening: { color: '#ff4e4e' },
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.85)', justifyContent: 'flex-end', padding: 16, paddingBottom: 40 },
  sheet: { backgroundColor: '#0d0d0d', borderRadius: 20, padding: 24, borderWidth: 1, borderColor: '#2a2a2a' },
  sheetTitle: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 11, letterSpacing: 2, marginBottom: 12 },
  sheetText: { color: '#ccc', fontFamily: 'SpaceMono', fontSize: 13, lineHeight: 20, marginBottom: 20 },
  sheetButtons: { flexDirection: 'row', gap: 12 },
  sheetButton: { flex: 1, paddingVertical: 14, borderRadius: 12, alignItems: 'center' },
  secondary: { backgroundColor: '#1a1a1a', borderWidth: 1, borderColor: '#333' },
  primary: { backgroundColor: '#fff' },
  secondaryText: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 13 },
  primaryText: { color: '#000', fontFamily: 'SpaceMono-Bold', fontSize: 13 },
});
