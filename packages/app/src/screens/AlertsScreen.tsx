import { FlatList, StyleSheet, Text, View } from 'react-native';
import type { AlertItem } from '../lib/alertsProtocol';
import { LEVEL_COLOURS, LEVEL_LABELS } from '../components/AlertBanner';
import { SEVERITY_LABELS, TRIAGE_LABEL, triageAlert } from '../lib/onDeviceTriage';
import { useAlertStore } from '../stores/alertStore';
import { useWorkspaceStore } from '../stores/workspaceStore';

const SOURCE_LABELS: Record<AlertItem['source'], string> = {
  log: 'LOG',
  health: 'HEALTH',
  escalation: 'ESCALATION',
};

function pad(n: number): string {
  return n < 10 ? '0' + n : String(n);
}

/** The alert's time on this phone's clock: HH:MM:SS, with the date if not today. */
export function localTime(at: string, now: Date = new Date()): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return '';
  const time = pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return time;
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + time;
}

/** Recent alerts from the active server, newest first (reached from AGENTS). */
export function AlertsScreen() {
  const alerts = useAlertStore(s => s.alerts);
  const alertsWorkspace = useAlertStore(s => s.workspaceId);
  const activeId = useWorkspaceStore(s => s.activeId);
  const shown = alertsWorkspace !== null && alertsWorkspace === activeId ? alerts : [];

  return (
    <FlatList
      style={styles.container}
      contentContainerStyle={styles.content}
      data={shown}
      keyExtractor={item => item.id}
      ListEmptyComponent={<Text style={styles.empty}>No alerts from this server yet.</Text>}
      renderItem={({ item }) => {
        const colour = LEVEL_COLOURS[item.level];
        // Part 3 feature 174: an on-device guess, offline. Display only: it decides nothing.
        const guess = triageAlert(item);
        return (
          <View
            style={[styles.row, { borderLeftColor: colour }]}
            accessible
            accessibilityLabel={LEVEL_LABELS[item.level] + ' ' + SOURCE_LABELS[item.source] + ': ' + item.title}
            testID={'alert-row-' + item.id}
          >
            <View style={styles.meta}>
              <Text style={[styles.level, { color: colour }]}>{LEVEL_LABELS[item.level]}</Text>
              <Text style={styles.source}>{SOURCE_LABELS[item.source]}</Text>
              <Text style={styles.time}>{localTime(item.at)}</Text>
            </View>
            <Text style={styles.title}>{item.title}</Text>
            {item.text !== '' && <Text style={styles.text}>{item.text}</Text>}
            <Text style={styles.guess} testID={'alert-guess-' + item.id}>
              {TRIAGE_LABEL.toUpperCase() + ': ' + SEVERITY_LABELS[guess.severity] + ' - ' + guess.summary}
            </Text>
          </View>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  content: { padding: 20 },
  empty: { color: '#444', fontFamily: 'SpaceMono', fontSize: 12, textAlign: 'center', marginTop: 40 },
  row: { borderLeftWidth: 3, paddingLeft: 12, paddingVertical: 10, marginBottom: 12, backgroundColor: '#0a0a0a' },
  meta: { flexDirection: 'row', gap: 10, marginBottom: 4 },
  level: { fontFamily: 'SpaceMono', fontSize: 10, letterSpacing: 2 },
  source: { fontFamily: 'SpaceMono', fontSize: 10, color: '#666', letterSpacing: 2 },
  time: { fontFamily: 'SpaceMono', fontSize: 10, color: '#666', marginLeft: 'auto', paddingRight: 8 },
  title: { fontFamily: 'SpaceMono', fontSize: 13, color: '#fff' },
  text: { fontFamily: 'SpaceMono', fontSize: 11, color: '#999', marginTop: 4, lineHeight: 16 },
  guess: { fontFamily: 'SpaceMono', fontSize: 10, color: '#777', marginTop: 6, fontStyle: 'italic' },
});
