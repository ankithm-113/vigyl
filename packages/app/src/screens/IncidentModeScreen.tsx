import { useEffect } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { INCIDENT_REFRESH_MS, deriveIncidentView, type TimelineItem } from '../lib/incidentMode';
import { useCommandStore } from '../stores/commandStore';
import { useConnectionStore } from '../stores/connectionStore';
import { useIncidentStore } from '../stores/incidentStore';
import { useWorkspaceStore } from '../stores/workspaceStore';

export interface IncidentModeActions {
  /** The app's existing deny path. False when nothing was sent. */
  deny(entryId: string, approvalId: string): boolean | void;
  incidentTimeline?(id: string): Promise<TimelineItem[] | null>;
}

export interface IncidentModeProps {
  actions: IncidentModeActions;
  /**
   * Bring this approval up with the biometric prompt: the same path as a
   * notification's "Approve on phone". This screen never approves by itself.
   */
  onApprove(approvalId: string): void;
  onExit(): void;
}

const STATUS_COLOUR: Record<string, string> = {
  investigating: '#ff2d55',
  identified: '#ff914e',
  monitoring: '#ffd24e',
  resolved: '#4eff91',
};

/**
 * Incident mode (part 2, feature 72): one screen with the open incident's
 * status, the latest ten timeline entries, the last actions, and big buttons
 * for the pending approval and a rollback proposal. Everything else is
 * hidden (the tab bar too). Entered from the incident banner; EXIT leaves.
 */
export function IncidentModeScreen({ actions, onApprove, onExit }: IncidentModeProps) {
  const open = useIncidentStore(s => s.open);
  const workspaceId = useIncidentStore(s => s.workspaceId);
  const timelines = useIncidentStore(s => s.timelines);
  const activeId = useWorkspaceStore(s => s.activeId);
  const commands = useCommandStore(s => s.commands);
  const connected = useConnectionStore(s => s.connected);
  const incident = workspaceId !== null && workspaceId === activeId ? open[0] : undefined;
  const incidentId = incident?.id;
  const fetchTimeline = actions.incidentTimeline;

  useEffect(() => {
    if (!incidentId || !connected || !fetchTimeline || workspaceId === null) return;
    let active = true;
    const load = () => {
      fetchTimeline(incidentId).then(items => {
        if (active && items) useIncidentStore.getState().setTimeline(workspaceId, incidentId, items);
      }, () => undefined);
    };
    load();
    const timer = setInterval(load, INCIDENT_REFRESH_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [incidentId, connected, fetchTimeline, workspaceId]);

  if (!incident) {
    return (
      <View style={styles.container}>
        <Text style={styles.calm}>No open incident.</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Exit incident mode" style={styles.exit} onPress={onExit}>
          <Text style={styles.exitText}>EXIT</Text>
        </Pressable>
      </View>
    );
  }

  const view = deriveIncidentView(incident, timelines[incident.id] ?? [], commands);
  const colour = STATUS_COLOUR[incident.status] ?? '#fff';

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content} testID="incident-mode">
      <View style={styles.header}>
        <Text style={styles.mode}>INCIDENT MODE</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Exit incident mode" style={styles.exit} onPress={onExit}>
          <Text style={styles.exitText}>EXIT</Text>
        </Pressable>
      </View>

      <View style={[styles.status, { borderColor: colour }]}>
        <Text style={[styles.severity, { color: colour }]}>{incident.severity} · {incident.status.toUpperCase()}</Text>
        <Text style={styles.title}>{incident.title}</Text>
        <Text style={styles.meta}>
          {(incident.service !== null ? incident.service + ' · ' : '') + 'since ' + incident.startedAt + ' UTC'}
        </Text>
        {!connected && <Text style={styles.offline}>Not connected. Buttons work again when the connection is back.</Text>}
      </View>

      {view.pending && (
        <View style={styles.block}>
          <Pressable
            testID="incident-approve"
            accessibilityRole="button"
            accessibilityLabel={'Approve pending: ' + view.pending.label}
            accessibilityState={{ disabled: !connected }}
            disabled={!connected}
            style={[styles.big, styles.approve, !connected && styles.disabled]}
            onPress={() => onApprove(view.pending!.approvalId)}
          >
            <Text style={styles.bigText}>APPROVE PENDING{view.pendingCount > 1 ? ' (' + view.pendingCount + ')' : ''}</Text>
            <Text style={styles.bigDetail} numberOfLines={2}>{view.pending.label}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={'Deny: ' + view.pending.label}
            disabled={!connected}
            style={styles.deny}
            onPress={() => { actions.deny(view.pending!.entryId, view.pending!.approvalId); }}
          >
            <Text style={styles.denyText}>DENY</Text>
          </Pressable>
        </View>
      )}

      {view.rollback && (
        <View style={styles.block}>
          <Pressable
            testID="incident-rollback"
            accessibilityRole="button"
            accessibilityLabel={'Approve rollback: ' + view.rollback.label}
            accessibilityState={{ disabled: !connected }}
            disabled={!connected}
            style={[styles.big, styles.rollback, !connected && styles.disabled]}
            onPress={() => onApprove(view.rollback!.approvalId)}
          >
            <Text style={styles.bigText}>ROLLBACK</Text>
            <Text style={styles.bigDetail} numberOfLines={2}>{view.rollback.label}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={'Deny rollback: ' + view.rollback.label}
            disabled={!connected}
            style={styles.deny}
            onPress={() => { actions.deny(view.rollback!.entryId, view.rollback!.approvalId); }}
          >
            <Text style={styles.denyText}>DENY</Text>
          </Pressable>
        </View>
      )}

      {!view.pending && !view.rollback && (
        <Text style={styles.none}>Nothing waiting for approval. Send a fix or a rollback from the command screen.</Text>
      )}

      <Text style={styles.section}>TIMELINE</Text>
      {view.timeline.length === 0 ? (
        <Text style={styles.none}>Nothing on the timeline yet.</Text>
      ) : view.timeline.map((item, i) => (
        <View key={item.at + i} style={styles.line}>
          <Text style={styles.time}>{item.at.slice(11, 16)}</Text>
          <Text style={styles.kind}>{item.kind}</Text>
          <Text style={styles.lineText} numberOfLines={2}>{item.text}</Text>
        </View>
      ))}

      <Text style={styles.section}>LAST ACTIONS</Text>
      {view.lastActions.length === 0 ? (
        <Text style={styles.none}>No commands from this phone yet.</Text>
      ) : view.lastActions.map(action => (
        <View key={action.id} style={styles.line}>
          <Text style={styles.kind}>{action.status === 'awaiting_approval' ? 'waiting' : action.status}</Text>
          <Text style={styles.lineText} numberOfLines={1}>{action.text}</Text>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  content: { padding: 16, paddingTop: 56, gap: 12 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  mode: { color: '#ff2d55', fontFamily: 'SpaceMono', fontSize: 16, letterSpacing: 3 },
  exit: { borderWidth: 1, borderColor: '#444', borderRadius: 6, minHeight: 44, minWidth: 64, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  exitText: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 12 },
  calm: { color: '#888', fontFamily: 'SpaceMono', fontSize: 14, padding: 16, paddingTop: 72 },
  status: { borderWidth: 1, borderRadius: 6, padding: 12, gap: 4 },
  severity: { fontFamily: 'SpaceMono', fontSize: 12, letterSpacing: 2 },
  title: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 16 },
  meta: { color: '#888', fontFamily: 'SpaceMono', fontSize: 11 },
  offline: { color: '#ffd24e', fontFamily: 'SpaceMono', fontSize: 11, marginTop: 4 },
  block: { gap: 6 },
  big: { borderRadius: 8, minHeight: 88, padding: 16, justifyContent: 'center' },
  approve: { backgroundColor: '#0b3d1f', borderWidth: 1, borderColor: '#4eff91' },
  rollback: { backgroundColor: '#3d2a0b', borderWidth: 1, borderColor: '#ff914e' },
  disabled: { opacity: 0.4 },
  bigText: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 18, letterSpacing: 2 },
  bigDetail: { color: '#ccc', fontFamily: 'SpaceMono', fontSize: 12, marginTop: 6 },
  deny: { alignSelf: 'flex-end', borderWidth: 1, borderColor: '#ff4e4e', borderRadius: 6, minHeight: 44, justifyContent: 'center', paddingHorizontal: 16 },
  denyText: { color: '#ff4e4e', fontFamily: 'SpaceMono', fontSize: 12 },
  none: { color: '#888', fontFamily: 'SpaceMono', fontSize: 12, lineHeight: 18 },
  section: { color: '#666', fontFamily: 'SpaceMono', fontSize: 10, letterSpacing: 2, marginTop: 8 },
  line: { flexDirection: 'row', gap: 8, alignItems: 'flex-start' },
  time: { color: '#888', fontFamily: 'SpaceMono', fontSize: 11, width: 44 },
  kind: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 11, width: 72 },
  lineText: { flex: 1, color: '#fff', fontFamily: 'SpaceMono', fontSize: 11, lineHeight: 16 },
});
