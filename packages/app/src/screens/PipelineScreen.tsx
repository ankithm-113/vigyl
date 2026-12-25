import { Fragment } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { AgentCard } from '../components/AgentCard';
import { MetricsWidget } from '../components/MetricsWidget';
import type { MetricsActions } from '../lib/metricsProtocol';
import { StatusBadge } from '../components/StatusBadge';
import { type ConnectionState, useConnectionStore } from '../stores/connectionStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { AlertBanner } from '../components/AlertBanner';
import { useAlertStore } from '../stores/alertStore';

type AgentState = ConnectionState['agentState'];

const AGENTS: {
  id: keyof AgentState;
  name: string;
  description: string;
  states: Readonly<Record<string, string>>;
}[] = [
  {
    id: 'supervisor',
    name: 'SUPERVISOR',
    description: 'Intent parsing · Command routing',
    states: {
      idle: 'Waiting for command',
      parsing: 'Parsing natural language...',
      routing: 'Routing to agent...',
    },
  },
  {
    id: 'machinePeer',
    name: 'MACHINE PEER',
    description: 'Command execution · Self-healing',
    states: {
      idle: 'Idle',
      executing: 'Executing command...',
      healing: 'Self-healing in progress...',
    },
  },
  {
    id: 'monitor',
    name: 'MONITOR',
    description: 'PTY stream watching · Error classification',
    states: {
      idle: 'Watching stream',
      watching: 'Monitoring output...',
      classifying: 'Classifying error...',
    },
  },
  {
    id: 'mcpGuy',
    name: 'MCP GUY',
    description: 'Firebase · GitHub · Database',
    states: {
      idle: 'Ready',
      calling: 'Calling MCP tool...',
      done: 'Tool call complete',
    },
  },
];

export function PipelineScreen({ metrics, openAlerts, openInbox }: Partial<MetricsActions> & { openAlerts?: () => void; openInbox?: () => void }) {
  const connectionId = useConnectionStore(s => s.connectionId);
  const workspaceId = useConnectionStore(s => s.workspaceId);
  const agentState = useConnectionStore(s => s.agentState);
  const connected = useConnectionStore(s => s.connected);
  const status = useConnectionStore(s => s.status);
  const workspace = useWorkspaceStore(s => s.workspaces.find(w => w.id === s.activeId));
  const alertCount = useAlertStore(s => (s.workspaceId !== null && s.workspaceId === workspace?.id ? s.alerts.length : 0));

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <AlertBanner />
      <Text accessibilityRole="header" style={styles.header}>AGENT PIPELINE</Text>
      <View style={styles.serverRow}>
        <Text style={styles.workspace} numberOfLines={1}>{workspace?.name ?? 'No server selected'}</Text>
        <StatusBadge status={status} />
      </View>
      <Text style={styles.subheader}>Real-time view of your infrastructure agents</Text>
      {status === 'unauthorized' && (
        <Text style={styles.unauthorized}>
          The server refused this device. Check the device id and secret under SERVERS.
        </Text>
      )}

      {openAlerts && (
        <Pressable
          style={styles.alertsButton}
          accessibilityRole="button"
          accessibilityLabel={'Open alerts, ' + alertCount + ' recent'}
          onPress={openAlerts}
        >
          <Text style={styles.alertsButtonText}>ALERTS ({alertCount})</Text>
        </Pressable>
      )}

      {/* Part 3 (167): everything waiting on you, ranked. */}
      {openInbox && (
        <Pressable style={styles.alertsButton} accessibilityRole="button" accessibilityLabel="Open the agent inbox" onPress={openInbox} testID="open-inbox">
          <Text style={styles.alertsButtonText}>INBOX</Text>
        </Pressable>
      )}

      <View style={styles.pipeline}>
        {AGENTS.map((agent, index) => {
          const state = agentState[agent.id];
          const isActive = connected && state !== 'idle';
          const stateLabel = Object.prototype.hasOwnProperty.call(agent.states, state)
            ? agent.states[state] ?? state
            : state;

          return (
            <Fragment key={agent.id}>
              <AgentCard
                name={agent.name}
                description={agent.description}
                state={state}
                stateLabel={stateLabel}
                isActive={isActive}
                connected={connected}
              />
              {index < AGENTS.length - 1 && (
                <View style={styles.connector}>
                  <View
                    testID={'pipeline-connector-' + agent.id}
                    style={[styles.connectorLine, isActive && styles.connectorLineActive]}
                  />
                </View>
              )}
            </Fragment>
          );
        })}
      </View>
      {metrics && connected && workspaceId === workspace?.id && (
        <MetricsWidget key={connectionId} metrics={metrics} />
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  content: { padding: 20, paddingTop: 60 },
  header: {
    color: '#fff',
    fontFamily: 'SpaceMono',
    fontSize: 18,
    letterSpacing: 4,
    marginBottom: 4,
  },
  serverRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 },
  workspace: { flex: 1, fontFamily: 'SpaceMono', fontSize: 11, color: '#888' },
  subheader: { color: '#444', fontFamily: 'SpaceMono', fontSize: 11, marginBottom: 32 },
  unauthorized: { color: '#ff4e4e', fontFamily: 'SpaceMono', fontSize: 12, lineHeight: 18, marginBottom: 16 },
  pipeline: { gap: 0 },
  alertsButton: { borderWidth: 1, borderColor: '#1a1a1a', borderRadius: 4, paddingVertical: 10, paddingHorizontal: 12, marginBottom: 20 },
  alertsButtonText: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 11, letterSpacing: 2 },
  connector: { alignItems: 'center', paddingVertical: 4 },
  connectorLine: { width: 1, height: 24, backgroundColor: '#1a1a1a' },
  connectorLineActive: { backgroundColor: '#333' },
});
