import { Pressable, StyleSheet, Text } from 'react-native';
import type { AlertLevel } from '../lib/alertsProtocol';
import { useAlertStore } from '../stores/alertStore';
import { useWorkspaceStore } from '../stores/workspaceStore';

export const LEVEL_COLOURS: Record<AlertLevel, string> = {
  info: '#888',
  warning: '#ffd24e',
  error: '#ff4e4e',
  critical: '#ff2d55',
};

export const LEVEL_LABELS: Record<AlertLevel, string> = {
  info: 'INFO',
  warning: 'WARNING',
  error: 'ERROR',
  critical: 'CRITICAL',
};

/**
 * The newest error or critical alert from the active server, at the top of
 * the main screens until tapped. Info and warning alerts only go to the list.
 */
export function AlertBanner() {
  const banner = useAlertStore(s => s.banner);
  const alertsWorkspace = useAlertStore(s => s.workspaceId);
  const activeId = useWorkspaceStore(s => s.activeId);
  if (!banner || alertsWorkspace === null || alertsWorkspace !== activeId) return null;
  const colour = LEVEL_COLOURS[banner.level];
  return (
    <Pressable
      testID="alert-banner"
      accessibilityRole="button"
      accessibilityLabel={LEVEL_LABELS[banner.level] + ' alert: ' + banner.title + '. Tap to dismiss.'}
      onPress={() => useAlertStore.getState().dismissBanner()}
      style={[styles.banner, { borderColor: colour }]}
    >
      <Text style={[styles.level, { color: colour }]}>{LEVEL_LABELS[banner.level]}</Text>
      <Text style={styles.title} numberOfLines={1}>{banner.title}</Text>
      {banner.text !== '' && <Text style={styles.text} numberOfLines={2}>{banner.text}</Text>}
      <Text style={styles.hint}>Tap to dismiss</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  banner: { borderWidth: 1, borderRadius: 4, padding: 12, marginBottom: 12, backgroundColor: '#0d0d0d' },
  level: { fontFamily: 'SpaceMono', fontSize: 10, letterSpacing: 2, marginBottom: 2 },
  title: { fontFamily: 'SpaceMono', fontSize: 13, color: '#fff' },
  text: { fontFamily: 'SpaceMono', fontSize: 11, color: '#aaa', marginTop: 4, lineHeight: 16 },
  hint: { fontFamily: 'SpaceMono', fontSize: 9, color: '#555', marginTop: 6 },
});
