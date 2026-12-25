import { useState } from 'react';
import { View, Text, StyleSheet, FlatList, KeyboardAvoidingView, Platform, Pressable, Modal } from 'react-native';
import * as Haptics from 'expo-haptics';
import { CommandBar } from '../components/CommandBar';
import { needsPlaintextConfirmation } from '../lib/lanAccess';
import { OutputStream } from '../components/OutputStream';
import { HITLModal } from '../components/HITLModal';
import { StatusBadge } from '../components/StatusBadge';
import { useCommandStore } from '../stores/commandStore';
import { useConnectionStore } from '../stores/connectionStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { paywallVisible, usePaywallStore } from '../stores/paywallStore';
import { PaywallScreen } from './PaywallScreen';
import { AlertBanner } from '../components/AlertBanner';
import { VoiceButton } from '../components/VoiceButton';
import { useSettingsStore } from '../stores/settingsStore';
import { useApprovalFocusStore } from '../stores/approvalFocusStore';
import type { SpeechApi } from '../lib/voice';
import { QueuePanel } from '../components/QueuePanel';
import { IncidentBanner } from '../components/IncidentBanner';
import { ImageAttachButton, type PickImage } from '../components/ImageAttachButton';
import { isPurchaseApproval } from '../lib/purchaseCard';
import { FEATURE_IMAGES } from '../lib/imageAttach';

/** Each returns false when the action was refused (nothing was sent). */
export interface HomeActions {
  send(text: string): boolean | void;
  /** `evidence.totp` (part 3, 139): a step-up code, only ever passed by the approval card after the device check. */
  approve(entryId: string, approvalId: string, evidence?: { totp: string }): boolean | void;
  deny(entryId: string, approvalId: string): boolean | void;
  /**
   * Part 2 (feature 67): keep a command typed with no connection for later.
   * Without it the bar stays off while disconnected, as before.
   */
  queue?(workspaceId: string, text: string): { ok: true } | { ok: false; message: string };
  /** Part 2 (feature 71): the full output behind a summarized result. */
  fullLogs?(entryId: string): Promise<boolean>;
  /** Part 3 (feature 164): what the server offers; the attach button needs 'images'. */
  features?(): readonly string[];
  /** Part 3 (feature 164): diagnose a screenshot; the reply text. Rejects with the reason. */
  diagnoseImage?(note: string, mime: string, data: string): Promise<string>;
}

const EXAMPLES = ['run the tests', 'show disk usage', 'what changed on main?'];

export function HomeScreen({ actions, speech, openIncident, pickImage }: {
  actions: HomeActions;
  speech?: () => SpeechApi | null;
  /** Part 2 (feature 72): enter incident mode from the banner. */
  openIncident?: () => void;
  /** Part 3 (164): the image picker, injectable in tests. */
  pickImage?: PickImage;
}) {
  const [draft, setDraft] = useState('');
  const commands = useCommandStore(s => s.commands);
  const status = useConnectionStore(s => s.status);
  const connected = useConnectionStore(s => s.connected);
  const workspace = useWorkspaceStore(s => s.workspaces.find(w => w.id === s.activeId));
  const paywall = usePaywallStore();
  const showPaywall = paywallVisible(paywall) && paywall.workspaceId === workspace?.id;
  const dismissPaywall = () => usePaywallStore.getState().dismiss();
  // The store prepends entries, so the first matching entry is the newest.
  const serverNow = useConnectionStore(s => s.serverNow);
  // A notification action may ask for one approval in particular (Wear OS).
  const focus = useApprovalFocusStore();
  const awaiting = commands.filter(entry => entry.status === 'awaiting_approval' && entry.approval);
  const pending = workspace && (awaiting.find(entry => entry.approval?.approvalId === focus.approvalId) ?? awaiting[0]);
  const voiceEnabled = useSettingsStore(s => s.voice);
  const [voiceMessage, setVoiceMessage] = useState<string | null>(null);
  // Part 3 (164): the last image diagnosis, or why it was refused.
  const [diagnosis, setDiagnosis] = useState<{ ok: boolean; text: string } | null>(null);
  // Approvals are answered over the socket. While it is down the modal hides
  // (a tap would go nowhere) and comes back on reconnect: the daemon still
  // holds the approval for this device.
  const waiting = connected ? pending : undefined;
  // Offline, a command is queued (part 2) unless the server refused this
  // device or plain ws:// still needs the user's go-ahead.
  const queueable = !connected && workspace !== undefined && typeof actions.queue === 'function' &&
    status !== 'unauthorized' && !needsPlaintextConfirmation(workspace);
  const disabled = !workspace || (!connected && !queueable);
  // Read on each render: a reconnect to another daemon changes what it offers.
  const imagesOffered = connected && typeof actions.diagnoseImage === 'function' &&
    (actions.features?.() ?? []).includes(FEATURE_IMAGES);

  const handleSend = (text: string): boolean => {
    if (disabled || !workspace) return false;
    if (!connected) {
      const queued = actions.queue?.(workspace.id, text);
      // A refusal (an approval, a full queue) keeps the text; the queue says why.
      if (!queued || !queued.ok) return false;
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      return true;
    }
    if (actions.send(text) === false) return false;
    // Haptic support must not determine whether a command is sent.
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    return true;
  };

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <View style={styles.header}>
        <View style={styles.heading}>
          <Text style={styles.title}>VIGYL</Text>
          <Text style={styles.workspace} numberOfLines={1}>{workspace?.name ?? 'No server selected'}</Text>
        </View>
        <StatusBadge status={status} />
      </View>

      {openIncident && <IncidentBanner onOpen={openIncident} />}

      <AlertBanner />

      {status === 'unauthorized' && (
        <Text style={styles.unauthorized}>
          The server refused this device. Check the device id and secret under SERVERS.
        </Text>
      )}

      {workspace && needsPlaintextConfirmation(workspace) ? (
        <View style={styles.empty}>
          <Text style={styles.lanTitle}>Not encrypted</Text>
          <Text style={styles.emptyText}>
            {workspace.host} is on your network, and the connection to it is plain ws:// with no encryption.
            Anyone on the same network can read your commands and their output. The device secret still
            decides who can run commands.
          </Text>
          <Text style={styles.emptyText}>Connect only on a network you trust. Vigyl asks once per server.</Text>
          <Pressable
            style={styles.lanButton}
            accessibilityRole="button"
            accessibilityLabel={'Connect to ' + workspace.host + ' without encryption'}
            onPress={() => { void useWorkspaceStore.getState().confirmPlaintext(workspace.id).catch(() => undefined); }}
          >
            <Text style={styles.lanButtonText}>I TRUST THIS NETWORK, CONNECT</Text>
          </Pressable>
        </View>
      ) : workspace ? (
        <FlatList
          data={commands}
          keyExtractor={c => c.id}
          inverted={commands.length > 0}
          contentContainerStyle={styles.list}
          keyboardShouldPersistTaps="handled"
          renderItem={({ item }) => (
            <OutputStream
              entry={item}
              {...(actions.fullLogs && connected ? { onFullLog: actions.fullLogs } : {})}
            />
          )}
          ListEmptyComponent={connected ? (
            <View style={styles.ready}>
              <Text style={styles.emptyText}>Server is ready. Try a command:</Text>
              <Text style={styles.exampleHint}>Tap an example to fill the command bar.</Text>
              {EXAMPLES.map(example => (
                <Pressable
                  key={example}
                  style={styles.example}
                  accessibilityRole="button"
                  accessibilityLabel={'Fill command: ' + example}
                  onPress={() => setDraft(example)}
                >
                  <Text style={styles.exampleText}>{example}</Text>
                </Pressable>
              ))}
            </View>
          ) : undefined}
        />
      ) : (
        <View style={styles.empty}>
          <Text style={styles.emptyText}>No workspace selected. Add or select a server under SERVERS.</Text>
        </View>
      )}

      {workspace && typeof actions.queue === 'function' && <QueuePanel workspaceId={workspace.id} />}

      {voiceEnabled && voiceMessage !== null && (
        <Text style={styles.voiceMessage} accessibilityLiveRegion="polite" testID="voice-message">{voiceMessage}</Text>
      )}

      {diagnosis !== null && (
        <Pressable
          onPress={() => setDiagnosis(null)}
          accessibilityRole="button"
          accessibilityHint="Dismisses the image result"
          style={styles.diagnosis}
          testID="image-diagnosis"
        >
          <Text style={[styles.diagnosisText, !diagnosis.ok && styles.diagnosisError]} selectable>{diagnosis.text}</Text>
        </Pressable>
      )}

      <CommandBar
        onSend={handleSend}
        disabled={disabled}
        value={draft}
        onChangeText={setDraft}
        accessory={voiceEnabled || imagesOffered ? (
          <>
            {imagesOffered && actions.diagnoseImage && (
              // The typed text goes with the image as its note; nothing runs from an image.
              <ImageAttachButton
                disabled={Boolean(waiting)}
                note={draft}
                diagnose={actions.diagnoseImage}
                onResult={(result) => {
                  setDiagnosis(result);
                  if (result.ok) setDraft('');
                }}
                {...(pickImage ? { pick: pickImage } : {})}
              />
            )}
            {voiceEnabled && (
              // Speech only fills the box; with an approval on screen it stays off.
              <VoiceButton
                onTranscript={setDraft}
                disabled={disabled || Boolean(waiting)}
                onMessage={setVoiceMessage}
                {...(speech ? { getApi: speech } : {})}
              />
            )}
          </>
        ) : undefined}
      />

      {pending && !connected && (
        <Text style={styles.held}>
          An approval is waiting. It will reappear when the connection is back.
        </Text>
      )}

      {waiting?.approval && (
        <HITLModal
          key={waiting.approval.approvalId}
          approval={waiting.approval}
          request={waiting.text}
          now={serverNow}
          // Part 3 (179): a purchase is never confirmed from a notification or the inbox.
          confirmOnOpen={focus.confirm && focus.approvalId === waiting.approval.approvalId && !isPurchaseApproval(waiting.approval)}
          onConfirmOnOpen={() => focus.take(waiting.approval!.approvalId)}
          onApprove={(approvalId, evidence) => evidence === undefined
            ? actions.approve(waiting.id, approvalId)
            : actions.approve(waiting.id, approvalId, evidence)}
          onDeny={(approvalId) => actions.deny(waiting.id, approvalId)}
        />
      )}
      {showPaywall && (
        <Modal testID="paywall-modal" visible transparent={false} animationType="slide" onRequestClose={dismissPaywall}>
          <PaywallScreen key={workspace?.id} status={paywall.status} onDismiss={dismissPaywall} />
        </Modal>
      )}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  diagnosis: { marginHorizontal: 16, marginBottom: 8, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: '#1f1f1f', backgroundColor: '#0d0d0d' },
  diagnosisText: { color: '#ccc', fontFamily: 'SpaceMono', fontSize: 12, lineHeight: 18 },
  diagnosisError: { color: '#ff4e4e' },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingTop: 60,
    paddingBottom: 16,
    borderBottomWidth: 1,
    borderBottomColor: '#1a1a1a',
    gap: 8,
  },
  heading: { flex: 1 },
  title: {
    fontFamily: 'SpaceMono',
    fontSize: 18,
    color: '#fff',
    letterSpacing: 4,
  },
  workspace: { fontFamily: 'SpaceMono', fontSize: 11, color: '#888', marginTop: 4 },
  voiceMessage: { color: '#ffd24e', fontFamily: 'SpaceMono', fontSize: 12, lineHeight: 18, paddingHorizontal: 16, paddingBottom: 8 },
  held: { color: '#ffd24e', fontFamily: 'SpaceMono', fontSize: 12, lineHeight: 18, paddingHorizontal: 16, paddingBottom: 8 },
  unauthorized: { color: '#ff4e4e', fontFamily: 'SpaceMono', fontSize: 12, lineHeight: 18, padding: 16 },
  list: { paddingHorizontal: 16, paddingBottom: 8 },
  ready: { paddingTop: 24, gap: 8 },
  exampleHint: { color: '#777', fontFamily: 'SpaceMono', fontSize: 12, marginBottom: 4 },
  example: { alignSelf: 'flex-start', borderWidth: 1, borderColor: '#1a1a1a', borderRadius: 6, minHeight: 44, justifyContent: 'center', paddingHorizontal: 12, paddingVertical: 8 },
  exampleText: { color: '#888', fontFamily: 'SpaceMono', fontSize: 13 },
  empty: { flex: 1, paddingHorizontal: 16, paddingTop: 16 },
  lanTitle: { color: '#ffd24e', fontFamily: 'SpaceMono', fontSize: 13, marginBottom: 8 },
  lanButton: { alignSelf: 'flex-start', borderWidth: 1, borderColor: '#ffd24e', borderRadius: 6, minHeight: 44, justifyContent: 'center', paddingHorizontal: 12, marginTop: 16 },
  lanButtonText: { color: '#ffd24e', fontFamily: 'SpaceMono', fontSize: 12 },
  emptyText: { color: '#888', fontFamily: 'SpaceMono', fontSize: 13, lineHeight: 20 },
});
