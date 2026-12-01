import { useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { Workspace } from '../lib/storage';

interface Props {
  workspace: Workspace;
  active: boolean;
  onSelect: () => void;
  onRemove: () => Promise<void>;
}

export function WorkspaceCard({ workspace, active, onSelect, onRemove }: Props) {
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const inFlight = useRef(false);
  const address = workspace.host + ':' + workspace.port;

  async function remove() {
    if (inFlight.current) return;
    inFlight.current = true;
    setRemoving(true);
    try {
      await onRemove();
    } finally {
      inFlight.current = false;
      setRemoving(false);
      setConfirming(false);
    }
  }

  return (
    <View style={[styles.card, active && styles.cardActive]}>
      {confirming ? (
        <>
          <Text style={styles.confirmation}>Remove {workspace.name}? Its secret is deleted from this phone.</Text>
          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={'Cancel removal of ' + workspace.name}
              disabled={removing}
              onPress={() => setConfirming(false)}
              style={styles.action}
            >
              <Text style={styles.actionText}>CANCEL</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={'Remove ' + workspace.name}
              accessibilityState={{ busy: removing }}
              disabled={removing}
              onPress={remove}
              style={styles.action}
            >
              <Text style={styles.deleteText}>{removing ? 'REMOVING...' : 'REMOVE'}</Text>
            </Pressable>
          </View>
        </>
      ) : (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={workspace.name + ', ' + address + (active ? ', active' : '')}
            accessibilityState={{ selected: active }}
            onPress={onSelect}
          >
            <View style={styles.header}>
              <Text style={styles.name}>{workspace.name}</Text>
              {active && <Text style={styles.activeBadge}>ACTIVE</Text>}
            </View>
            <Text style={styles.host}>{address}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={'Delete ' + workspace.name}
            onPress={() => setConfirming(true)}
            style={[styles.action, styles.deleteAction]}
          >
            <Text style={styles.deleteText}>DELETE</Text>
          </Pressable>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#0a0a0a', borderRadius: 12, padding: 16,
    marginBottom: 12, borderWidth: 1, borderColor: '#1a1a1a',
  },
  cardActive: { borderColor: '#fff' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 6 },
  name: { flexShrink: 1, color: '#fff', fontFamily: 'SpaceMono', fontSize: 14 },
  activeBadge: {
    color: '#000', backgroundColor: '#fff', fontFamily: 'SpaceMono', fontSize: 9,
    paddingHorizontal: 8, paddingVertical: 3, borderRadius: 4,
  },
  host: { color: '#444', fontFamily: 'SpaceMono', fontSize: 11 },
  confirmation: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 12 },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 12, marginTop: 8 },
  action: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 8 },
  deleteAction: { alignSelf: 'flex-end', marginBottom: -8 },
  actionText: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 11 },
  deleteText: { color: '#ff4e4e', fontFamily: 'SpaceMono', fontSize: 11 },
});
