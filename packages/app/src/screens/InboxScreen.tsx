import { useCallback, useEffect, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { routeInboxAction, type InboxItem } from '../lib/inboxProtocol';
import { VoiceAgentPanel } from '../components/VoiceAgentPanel';
import type { SpeechApi } from '../lib/voice';
import { useApprovalFocusStore } from '../stores/approvalFocusStore';
import { useCommandStore } from '../stores/commandStore';
import { useInboxStore } from '../stores/inboxStore';
import { useWorkspaceStore } from '../stores/workspaceStore';

/**
 * Part 3 feature 167: everything the agents need from you, most urgent first.
 *
 * The screen decides nothing. APPROVE brings that approval's card up on the
 * command screen and starts its biometric prompt (the same path as "Approve
 * on phone"); DENY is the ordinary deny for that card. An item this phone has
 * no card for (asked on another device or in a chat it does not own) can only
 * be read here.
 */
export interface InboxActions {
  inbox(): Promise<InboxItem[] | null>;
  deny(entryId: string, approvalId: string): boolean | void;
  readOnly(command: string): Promise<string | null>;
  send(text: string): boolean | void;
}

/** One empty list, so the store selector returns the same value while nothing is loaded. */
const NO_ITEMS: InboxItem[] = [];

const KIND_LABEL: Record<InboxItem['kind'], string> = { approval: 'APPROVAL', question: 'QUESTION', decision: 'DECISION', summary: 'SUMMARY' };
const RISK_COLOUR: Record<NonNullable<InboxItem['risk']>, string> = { destructive: '#ff4e4e', write: '#ffd24e', read: '#4eff91' };

function findEntry(approvalId: string): { entryId: string } | null {
  const entry = useCommandStore.getState().commands.find(e =>
    e.status === 'awaiting_approval' && e.approval?.approvalId === approvalId && e.approval.decision === undefined);
  return entry ? { entryId: entry.id } : null;
}

export function InboxScreen({ actions, openHome, speech }: { actions: InboxActions; openHome?: () => void; speech?: () => SpeechApi | null }) {
  const activeId = useWorkspaceStore(s => s.activeId);
  const items = useInboxStore(s => (s.workspaceId !== null && s.workspaceId === activeId ? s.items : NO_ITEMS));
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    const workspaceId = useWorkspaceStore.getState().activeId;
    if (workspaceId === null) return;
    setLoading(true);
    try {
      const got = await actions.inbox();
      if (got === null) setMessage('This server does not have the inbox.');
      else {
        useInboxStore.getState().setItems(workspaceId, got);
        setMessage(null);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not load the inbox.');
    } finally {
      setLoading(false);
    }
  }, [actions]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = (item: InboxItem, action: 'approve' | 'deny') => {
    const route = routeInboxAction(item, action, findEntry);
    if (route.kind === 'unavailable') {
      setMessage(route.reason);
      return;
    }
    if (route.kind === 'focus') {
      // A request to ASK: the card and its biometric prompt decide.
      useApprovalFocusStore.getState().focus(route.approvalId, route.confirm);
      openHome?.();
      return;
    }
    const sent = actions.deny(route.entryId, route.approvalId);
    setMessage(sent === false ? 'Not sent: not connected.' : 'Denied.');
    void load();
  };

  return (
    <FlatList
      style={styles.container}
      contentContainerStyle={styles.content}
      data={items}
      keyExtractor={item => item.id}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => { void load(); }} />}
      ListHeaderComponent={
        <View>
          <VoiceAgentPanel readOnly={actions.readOnly} send={actions.send} {...(speech ? { speech } : {})} />
          {message !== null && <Text style={styles.message} testID="inbox-message">{message}</Text>}
        </View>
      }
      ListEmptyComponent={loading ? undefined : <Text style={styles.empty}>Nothing needs you right now.</Text>}
      renderItem={({ item }) => (
        <View style={[styles.row, { borderLeftColor: item.risk ? RISK_COLOUR[item.risk] : '#444' }]} testID={'inbox-row-' + item.id}>
          <View style={styles.meta}>
            <Text style={styles.kind}>{KIND_LABEL[item.kind]}</Text>
            {item.risk && <Text style={[styles.kind, { color: RISK_COLOUR[item.risk] }]}>{item.risk.toUpperCase()}</Text>}
            <Text style={styles.source}>{item.source}</Text>
          </View>
          <Text style={styles.title}>{item.title}</Text>
          {item.detail !== '' && <Text style={styles.detail}>{item.detail}</Text>}
          {(item.actions.includes('approve') || item.actions.includes('deny')) && (
            <View style={styles.buttons}>
              {item.actions.includes('deny') && (
                <Pressable onPress={() => act(item, 'deny')} style={styles.button} accessibilityRole="button" testID={'inbox-deny-' + item.id}>
                  <Text style={styles.buttonText}>DENY</Text>
                </Pressable>
              )}
              {item.actions.includes('approve') && (
                <Pressable onPress={() => act(item, 'approve')} style={styles.button} accessibilityRole="button" testID={'inbox-approve-' + item.id}>
                  <Text style={styles.buttonText}>REVIEW TO APPROVE</Text>
                </Pressable>
              )}
            </View>
          )}
        </View>
      )}
    />
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  content: { padding: 20 },
  empty: { color: '#444', fontFamily: 'SpaceMono', fontSize: 12, textAlign: 'center', marginTop: 40 },
  message: { color: '#999', fontFamily: 'SpaceMono', fontSize: 11, marginBottom: 12 },
  row: { borderLeftWidth: 3, paddingLeft: 12, paddingVertical: 10, marginBottom: 12, backgroundColor: '#0a0a0a' },
  meta: { flexDirection: 'row', gap: 10, marginBottom: 4 },
  kind: { fontFamily: 'SpaceMono', fontSize: 10, color: '#888', letterSpacing: 2 },
  source: { fontFamily: 'SpaceMono', fontSize: 10, color: '#666', marginLeft: 'auto', paddingRight: 8 },
  title: { fontFamily: 'SpaceMono', fontSize: 13, color: '#fff' },
  detail: { fontFamily: 'SpaceMono', fontSize: 11, color: '#999', marginTop: 4, lineHeight: 16 },
  buttons: { flexDirection: 'row', gap: 12, marginTop: 8 },
  button: { borderWidth: 1, borderColor: '#333', paddingHorizontal: 12, paddingVertical: 6 },
  buttonText: { fontFamily: 'SpaceMono', fontSize: 11, color: '#fff' },
});
