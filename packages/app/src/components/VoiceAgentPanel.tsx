import { useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { VoiceButton } from './VoiceButton';
import { createVoiceAgent } from '../lib/voiceAgent';
import { speak as ttsSpeak } from '../lib/tts';
import type { SpeechApi } from '../lib/voice';
import type { GateResult } from '../lib/biometricGate';
import { requireBiometric } from '../hooks/useBiometric';
import { useSettingsStore } from '../stores/settingsStore';

/**
 * Part 3 feature 161: the hands-free voice agent. Off unless settings.voiceAgent.
 *
 * Its props are the whole of what it can do: run one of the fixed read
 * commands (readOnly) and, after a tap and the biometric prompt, send a
 * spoken request as an ordinary command (send). There is no approve or deny
 * prop, so nothing said here can decide an approval; a request that needs one
 * comes back as the usual approval card with its own biometric check.
 */
export interface VoiceAgentPanelProps {
  readOnly(command: string): Promise<string | null>;
  send(text: string): boolean | void;
  speech?: () => SpeechApi | null;
  speak?: (text: string) => void;
  confirm?: (prompt: string) => Promise<GateResult>;
  disabled?: boolean;
}

export function VoiceAgentPanel({ readOnly, send, speech, speak = ttsSpeak, confirm = requireBiometric, disabled = false }: VoiceAgentPanelProps) {
  const enabled = useSettingsStore(s => s.loaded && s.voiceAgent);
  const [proposal, setProposal] = useState<string | null>(null);
  const [heard, setHeard] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const latest = useRef({ readOnly, speak });
  latest.current = { readOnly, speak };

  const agent = useMemo(() => createVoiceAgent({
    enabled: () => useSettingsStore.getState().voiceAgent,
    read: command => latest.current.readOnly(command),
    propose: text => setProposal(text),
    speak: text => {
      setHeard(text);
      latest.current.speak(text);
    },
  }), []);

  if (!enabled) return null;

  const sendProposal = async () => {
    if (proposal === null || sending) return;
    setSending(true);
    try {
      const gate = await confirm('Send this voice request to the server');
      if (!gate.ok) {
        setNotice(gate.message);
        return;
      }
      const sent = send(proposal);
      setNotice(sent === false ? 'Not sent: not connected.' : 'Sent. If it needs approval, the approval card will ask for your fingerprint.');
      if (sent !== false) setProposal(null);
    } finally {
      setSending(false);
    }
  };

  return (
    <View style={styles.panel} testID="voice-agent">
      <View style={styles.row}>
        <Text style={styles.label}>VOICE AGENT</Text>
        <VoiceButton
          onTranscript={text => { void agent.turn(text); }}
          disabled={disabled}
          onMessage={setNotice}
          {...(speech ? { getApi: speech } : {})}
        />
      </View>
      <Text style={styles.hint}>Ask for status, alerts, the inbox, metrics or who is on call. It never approves.</Text>
      {heard !== null && <Text style={styles.heard} accessibilityLiveRegion="polite" testID="voice-agent-said">{heard}</Text>}
      {proposal !== null && (
        <View style={styles.card} testID="voice-proposal">
          <Text style={styles.cardTitle}>VOICE REQUEST</Text>
          <Text style={styles.cardText}>{proposal}</Text>
          <View style={styles.buttons}>
            <Pressable onPress={() => setProposal(null)} style={styles.button} accessibilityRole="button" testID="voice-proposal-discard">
              <Text style={styles.buttonText}>DISCARD</Text>
            </Pressable>
            <Pressable onPress={() => { void sendProposal(); }} disabled={sending} style={styles.button} accessibilityRole="button" testID="voice-proposal-send">
              <Text style={styles.buttonText}>SEND</Text>
            </Pressable>
          </View>
        </View>
      )}
      {notice !== null && <Text style={styles.notice} testID="voice-agent-notice">{notice}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { borderWidth: 1, borderColor: '#1a1a1a', padding: 12, marginBottom: 16 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  label: { fontFamily: 'SpaceMono', fontSize: 10, color: '#888', letterSpacing: 2 },
  hint: { fontFamily: 'SpaceMono', fontSize: 10, color: '#555', marginTop: 6 },
  heard: { fontFamily: 'SpaceMono', fontSize: 12, color: '#ddd', marginTop: 8 },
  card: { marginTop: 10, borderLeftWidth: 3, borderLeftColor: '#ffd24e', paddingLeft: 10 },
  cardTitle: { fontFamily: 'SpaceMono', fontSize: 10, color: '#ffd24e', letterSpacing: 2 },
  cardText: { fontFamily: 'SpaceMono', fontSize: 13, color: '#fff', marginTop: 4 },
  buttons: { flexDirection: 'row', gap: 12, marginTop: 8 },
  button: { borderWidth: 1, borderColor: '#333', paddingHorizontal: 12, paddingVertical: 6 },
  buttonText: { fontFamily: 'SpaceMono', fontSize: 11, color: '#fff' },
  notice: { fontFamily: 'SpaceMono', fontSize: 11, color: '#999', marginTop: 8 },
});
