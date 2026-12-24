import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { formatAge } from '../lib/offlineQueue';
import { offlineQueue, useQueueStore } from '../stores/queueStore';

/**
 * The offline queue on the command screen (part 2, feature 67): each queued
 * command with a PENDING chip, the stop after a failure, and the "still
 * send?" question for one older than 30 minutes. Approvals never appear
 * here: the queue refuses them.
 */
export function QueuePanel({ workspaceId, now = Date.now }: { workspaceId: string; now?: () => number }) {
  const all = useQueueStore(s => s.items);
  const pausedIds = useQueueStore(s => s.paused);
  const notice = useQueueStore(s => s.notice);
  const stale = useQueueStore(s => s.stale);
  const items = all.filter(item => item.workspaceId === workspaceId);
  const paused = pausedIds.includes(workspaceId);
  const at = now();

  return (
    <View>
      {notice !== null && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={notice + ' Tap to dismiss.'}
          onPress={() => useQueueStore.getState().setNotice(null)}
        >
          <Text style={styles.notice} accessibilityLiveRegion="polite" testID="queue-notice">{notice}</Text>
        </Pressable>
      )}
      {items.length > 0 && (
        <View style={styles.panel} testID="offline-queue">
          <Text style={styles.heading}>
            {paused ? 'STOPPED AFTER A FAILED COMMAND' : 'WAITING FOR THE CONNECTION'} · {items.length}
          </Text>
          {items.map(item => (
            <View key={item.id} style={styles.row}>
              <Text style={styles.chip} accessibilityLabel="Pending">PENDING</Text>
              <Text style={styles.text} numberOfLines={1}>{item.text}</Text>
              <Text style={styles.age}>{formatAge(at - item.queuedAt)}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={'Remove queued command: ' + item.text}
                onPress={() => offlineQueue.remove(item.id)}
                style={styles.remove}
              >
                <Text style={styles.removeText}>×</Text>
              </Pressable>
            </View>
          ))}
          {paused && (
            <View style={styles.actions}>
              <Pressable accessibilityRole="button" style={styles.button} onPress={() => offlineQueue.resume(workspaceId)}>
                <Text style={styles.buttonText}>SEND THE REST</Text>
              </Pressable>
              <Pressable accessibilityRole="button" style={styles.button} onPress={() => offlineQueue.clear(workspaceId)}>
                <Text style={styles.buttonText}>CLEAR</Text>
              </Pressable>
            </View>
          )}
        </View>
      )}
      {stale !== null && stale.item.workspaceId === workspaceId && (
        <Modal testID="stale-question" visible transparent animationType="fade" onRequestClose={() => useQueueStore.getState().answer(false)}>
          <View style={styles.backdrop}>
            <View style={styles.dialog}>
              <Text style={styles.dialogTitle}>Still send this?</Text>
              <Text style={styles.dialogCommand}>{stale.item.text}</Text>
              <Text style={styles.dialogText}>
                You typed it {formatAge(stale.ageMs)} while offline. Things may have changed since.
              </Text>
              <View style={styles.actions}>
                <Pressable accessibilityRole="button" style={styles.button} onPress={() => useQueueStore.getState().answer(true)}>
                  <Text style={styles.buttonText}>SEND</Text>
                </Pressable>
                <Pressable accessibilityRole="button" style={styles.button} onPress={() => useQueueStore.getState().answer(false)}>
                  <Text style={styles.buttonText}>DROP IT</Text>
                </Pressable>
              </View>
            </View>
          </View>
        </Modal>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  notice: { color: '#ffd24e', fontFamily: 'SpaceMono', fontSize: 12, lineHeight: 18, paddingHorizontal: 16, paddingBottom: 8 },
  panel: { borderTopWidth: 1, borderTopColor: '#1a1a1a', paddingHorizontal: 16, paddingVertical: 8, gap: 6 },
  heading: { color: '#888', fontFamily: 'SpaceMono', fontSize: 10, letterSpacing: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 },
  chip: { color: '#ffd24e', borderColor: '#ffd24e', borderWidth: 1, borderRadius: 4, paddingHorizontal: 6, fontFamily: 'SpaceMono', fontSize: 10 },
  text: { flex: 1, color: '#fff', fontFamily: 'SpaceMono', fontSize: 12 },
  age: { color: '#666', fontFamily: 'SpaceMono', fontSize: 10 },
  remove: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  removeText: { color: '#888', fontSize: 18 },
  actions: { flexDirection: 'row', gap: 8, marginTop: 4 },
  button: { borderWidth: 1, borderColor: '#444', borderRadius: 6, minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 },
  buttonText: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 12 },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.8)', justifyContent: 'center', padding: 24 },
  dialog: { backgroundColor: '#0d0d0d', borderWidth: 1, borderColor: '#333', borderRadius: 8, padding: 16, gap: 8 },
  dialogTitle: { color: '#ffd24e', fontFamily: 'SpaceMono', fontSize: 14 },
  dialogCommand: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 13 },
  dialogText: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 12, lineHeight: 18 },
});
