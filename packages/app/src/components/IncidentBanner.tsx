import { Pressable, StyleSheet, Text } from 'react-native';
import { useIncidentStore } from '../stores/incidentStore';
import { useWorkspaceStore } from '../stores/workspaceStore';

/** "SEV1 incident open" on the command screen; a tap enters incident mode (part 2, feature 72). */
export function IncidentBanner({ onOpen }: { onOpen: () => void }) {
  const open = useIncidentStore(s => s.open);
  const incidentsWorkspace = useIncidentStore(s => s.workspaceId);
  const activeId = useWorkspaceStore(s => s.activeId);
  const incident = open[0];
  if (!incident || incidentsWorkspace === null || incidentsWorkspace !== activeId) return null;
  const more = open.length > 1 ? ' (+' + (open.length - 1) + ' more)' : '';
  return (
    <Pressable
      testID="incident-banner"
      accessibilityRole="button"
      accessibilityLabel={incident.severity + ' incident open: ' + incident.title + '. Open incident mode.'}
      onPress={onOpen}
      style={styles.banner}
    >
      <Text style={styles.level}>{incident.severity} INCIDENT · {incident.status.toUpperCase()}{more}</Text>
      <Text style={styles.title} numberOfLines={1}>{incident.title}</Text>
      <Text style={styles.hint}>Tap for incident mode</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  banner: { borderWidth: 1, borderColor: '#ff2d55', borderRadius: 4, padding: 12, marginHorizontal: 16, marginTop: 12, backgroundColor: '#1a0006' },
  level: { fontFamily: 'SpaceMono', fontSize: 10, letterSpacing: 2, color: '#ff2d55', marginBottom: 2 },
  title: { fontFamily: 'SpaceMono', fontSize: 13, color: '#fff' },
  hint: { fontFamily: 'SpaceMono', fontSize: 10, color: '#888', marginTop: 4 },
});
