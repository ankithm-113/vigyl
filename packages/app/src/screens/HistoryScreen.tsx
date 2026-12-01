import { useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { type CommandEntry, useCommandStore } from '../stores/commandStore';
import { useWorkspaceStore } from '../stores/workspaceStore';

// Match OutputStream's marks, colours and accessible names.
const STATES: Record<CommandEntry['status'], { icon: string; color: string; label: string }> = {
  pending: { icon: '○', color: '#555', label: 'Pending' },
  streaming: { icon: '●', color: '#888', label: 'Streaming' },
  success: { icon: '✓', color: '#4eff91', label: 'Success' },
  error: { icon: '✗', color: '#ff4e4e', label: 'Error' },
  awaiting_approval: { icon: '?', color: '#ffd24e', label: 'Waiting for approval' },
  denied: { icon: '⊘', color: '#ff914e', label: 'Denied' },
};

function HistoryRow({ entry, expanded, toggle }: {
  entry: CommandEntry;
  expanded: boolean;
  toggle: () => void;
}) {
  const state = STATES[entry.status];
  const time = entry.timestamp.toLocaleString([], {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  const plannedCommand = entry.status === 'awaiting_approval' && entry.approval?.command
    ? 'Will run: ' + entry.approval.command
    : undefined;
  const details = (
    <>
      <Text accessibilityLabel={state.label} style={[styles.status, { color: state.color }]}>{state.icon}</Text>
      <View style={styles.rowContent}>
        <Text style={styles.command}>{entry.text}</Text>
        <Text style={styles.time}>{time}</Text>
        {entry.message ? <Text style={[styles.message, { color: state.color }]}>{entry.message}</Text> : null}
        {plannedCommand ? <Text style={[styles.message, { color: state.color }]}>{plannedCommand}</Text> : null}
      </View>
    </>
  );

  return (
    <View style={styles.row}>
      {entry.output.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={[state.label, entry.text, time, entry.message, plannedCommand].filter(Boolean).join(', ')}
          accessibilityState={{ expanded }}
          onPress={toggle}
          style={styles.rowDetails}
        >
          {details}
        </Pressable>
      ) : (
        <View style={styles.rowDetails}>{details}</View>
      )}
      {expanded && entry.output.length > 0 && (
        <View style={styles.outputContainer}>
          {entry.output.map((line, index) => (
            <Text key={index} style={styles.outputLine}>{line}</Text>
          ))}
        </View>
      )}
    </View>
  );
}

export function HistoryScreen() {
  const workspace = useWorkspaceStore(s => s.workspaces.find(w => w.id === s.activeId));
  const workspaceId = useCommandStore(s => s.workspaceId);
  const commands = useCommandStore(s => s.commands);
  const clear = useCommandStore(s => s.clear);

  // During a server switch, don't display or clear history under the wrong name.
  const scoped = workspace?.id === workspaceId;
  return (
    <HistoryList
      key={JSON.stringify([workspace?.id, workspaceId])}
      serverName={workspace?.name}
      commands={scoped ? commands : []}
      clear={clear}
    />
  );
}

function HistoryList({ serverName, commands, clear }: {
  serverName?: string;
  commands: CommandEntry[];
  clear: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const empty = commands.length === 0;
  const showConfirmation = confirming && !empty;

  function toggle(id: string) {
    setExpandedIds(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <View style={styles.headerRow}>
          <Text accessibilityRole="header" style={styles.title}>HISTORY</Text>
          {!showConfirmation && (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: empty }}
              disabled={empty}
              onPress={() => setConfirming(true)}
            >
              <Text style={[styles.clearText, empty && styles.disabled]}>CLEAR</Text>
            </Pressable>
          )}
        </View>
        <Text style={styles.server}>{serverName ?? 'No server selected'}</Text>
        {showConfirmation && (
          <View style={styles.confirmation}>
            <Text style={styles.confirmationText}>Clear history for {serverName}?</Text>
            <View style={styles.confirmationActions}>
              <Pressable accessibilityRole="button" onPress={() => setConfirming(false)}>
                <Text style={styles.cancelText}>CANCEL</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setConfirming(false);
                  setExpandedIds(new Set());
                  clear();
                }}
              >
                <Text style={[styles.clearText, styles.confirmText]}>CLEAR</Text>
              </Pressable>
            </View>
          </View>
        )}
      </View>
      <FlatList
        data={commands}
        keyExtractor={entry => entry.id}
        contentContainerStyle={styles.list}
        extraData={expandedIds}
        renderItem={({ item }) => (
          <HistoryRow entry={item} expanded={expandedIds.has(item.id)} toggle={() => toggle(item.id)} />
        )}
        ListEmptyComponent={
          <View>
            <Text style={styles.empty}>No commands yet</Text>
            {!serverName && <Text style={styles.emptyHint}>Add or select a server under SERVERS.</Text>}
          </View>
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  header: {
    paddingHorizontal: 20,
    paddingTop: 60,
    paddingBottom: 16,
    borderBottomWidth: 1,
    borderBottomColor: '#1a1a1a',
  },
  headerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  title: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 18, letterSpacing: 4 },
  clearText: { color: '#444', fontFamily: 'SpaceMono', fontSize: 11 },
  disabled: { opacity: 0.4 },
  server: { color: '#888', fontFamily: 'SpaceMono', fontSize: 11, marginTop: 4 },
  confirmation: { marginTop: 12, padding: 12, borderWidth: 1, borderColor: '#1a1a1a' },
  confirmationText: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 12 },
  confirmationActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 20, marginTop: 12 },
  cancelText: { color: '#888', fontFamily: 'SpaceMono', fontSize: 11 },
  confirmText: { color: '#ff4e4e' },
  list: { padding: 16 },
  row: { paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#0d0d0d' },
  rowDetails: { flexDirection: 'row', gap: 12 },
  status: { fontFamily: 'SpaceMono', fontSize: 12, paddingTop: 2 },
  rowContent: { flex: 1 },
  command: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 13 },
  time: { color: '#333', fontFamily: 'SpaceMono', fontSize: 10, marginTop: 4 },
  message: { marginTop: 6, fontFamily: 'SpaceMono', fontSize: 11, lineHeight: 18 },
  outputContainer: {
    marginTop: 6,
    marginLeft: 24,
    backgroundColor: '#0a0a0a',
    borderRadius: 6,
    padding: 8,
    borderLeftWidth: 2,
    borderLeftColor: '#222',
  },
  outputLine: { color: '#777', fontFamily: 'SpaceMono', fontSize: 11, lineHeight: 18 },
  empty: { color: '#333', fontFamily: 'SpaceMono', fontSize: 12, textAlign: 'center', marginTop: 40 },
  emptyHint: { color: '#888', fontFamily: 'SpaceMono', fontSize: 11, textAlign: 'center', marginTop: 8 },
});
