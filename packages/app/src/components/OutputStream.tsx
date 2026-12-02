import { useState } from 'react';
import { View, Text, StyleSheet, Pressable } from 'react-native';
import type { CommandEntry } from '../stores/commandStore';

const STATES: Record<CommandEntry['status'], { icon: string; color: string; label: string }> = {
  pending: { icon: '○', color: '#555', label: 'Pending' },
  streaming: { icon: '●', color: '#888', label: 'Streaming' },
  success: { icon: '✓', color: '#4eff91', label: 'Success' },
  error: { icon: '✗', color: '#ff4e4e', label: 'Error' },
  awaiting_approval: { icon: '?', color: '#ffd24e', label: 'Waiting for approval' },
  denied: { icon: '⊘', color: '#ff914e', label: 'Denied' },
};

export function OutputStream({ entry }: { entry: CommandEntry }) {
  const { text, output, status, timestamp, message } = entry;
  const state = STATES[status];
  const [expanded, setExpanded] = useState(false);
  const visibleOutput = expanded ? output : output.slice(-8);

  return (
    <View style={styles.container}>
      <View style={styles.commandRow}>
        <Text style={[styles.statusIcon, { color: state.color }]} accessibilityLabel={state.label}>
          {state.icon}
        </Text>
        <Text style={styles.commandText}>{text}</Text>
        <Text style={styles.timestamp}>
          {timestamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
        </Text>
      </View>
      {output.length > 0 && (
        <View style={styles.outputContainer}>
          {output.length > 8 && (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={() => setExpanded(value => !value)}
            >
              <Text style={styles.expandOutput}>
                {expanded ? 'Show last 8 lines' : 'Show all ' + output.length + ' lines'}
              </Text>
            </Pressable>
          )}
          {visibleOutput.map((line, i) => (
            <Text key={i} style={styles.outputLine}>{line}</Text>
          ))}
        </View>
      )}
      {status === 'awaiting_approval' && (
        <Text style={[styles.message, { color: state.color }]}>{state.label}</Text>
      )}
      {message ? (
        <Text style={[styles.message, { color: state.color }]}>{message}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginBottom: 12,
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#111',
  },
  commandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  statusIcon: { fontFamily: 'SpaceMono', fontSize: 12, width: 14 },
  commandText: {
    flex: 1,
    color: '#fff',
    fontFamily: 'SpaceMono',
    fontSize: 13,
  },
  timestamp: { color: '#333', fontFamily: 'SpaceMono', fontSize: 10 },
  outputContainer: {
    marginTop: 6,
    marginLeft: 22,
    backgroundColor: '#0a0a0a',
    borderRadius: 6,
    padding: 8,
    borderLeftWidth: 2,
    borderLeftColor: '#222',
  },
  expandOutput: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 11, paddingVertical: 6 },
  outputLine: {
    color: '#999',
    fontFamily: 'SpaceMono',
    fontSize: 11,
    lineHeight: 18,
  },
  message: { marginTop: 6, marginLeft: 22, fontFamily: 'SpaceMono', fontSize: 11, lineHeight: 18 },
});
