import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useConnectionStore } from '../stores/connectionStore';

export function PipelineScreen() {
  const agentState = useConnectionStore(s => s.agentState);
  const agents = [
    ['Supervisor', agentState.supervisor],
    ['Machine peer', agentState.machinePeer],
    ['Monitor', agentState.monitor],
    ['MCP guy', agentState.mcpGuy],
  ];

  return (
    <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>AGENT PIPELINE</Text>
        <Text style={styles.notice}>Digital Twin arrives on Days 10-12.</Text>
        {agents.map(([name, state]) => (
          <View key={name} style={styles.row}>
            <Text style={styles.name}>{name}</Text>
            <Text style={styles.state}>{state}</Text>
          </View>
        ))}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  content: { padding: 20 },
  title: { fontFamily: 'SpaceMono', fontSize: 18, letterSpacing: 2, color: '#fff' },
  notice: { fontFamily: 'SpaceMono', fontSize: 12, color: '#888', marginTop: 8, marginBottom: 24 },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 16,
    borderBottomWidth: 1,
    borderBottomColor: '#1a1a1a',
  },
  name: { fontFamily: 'SpaceMono', fontSize: 14, color: '#fff' },
  state: { fontFamily: 'SpaceMono', fontSize: 13, color: '#aaa' },
});
