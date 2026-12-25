import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { formatPlan, formatUptime, ServerInfoRequestError, type ServerInfo, type ServerInfoActions } from '../lib/serverInfo';
import { useWorkspaceStore } from '../stores/workspaceStore';
import type { AutonomyActions, AutonomySummary } from '../lib/autonomyView';

const notConnected = 'Not connected to the server.';

type Props = Partial<ServerInfoActions & AutonomyActions>;

export function ServerInfoScreen({ serverInfo, autonomy }: Props) {
  const activeId = useWorkspaceStore(s => s.activeId);
  // A switch must discard the previous server's data and any outstanding reply.
  return <ServerDetails key={activeId} serverInfo={serverInfo} autonomy={autonomy} />;
}

/**
 * Part 3 (168): what the autonomy card shows. 'unsupported' is an older
 * daemon (never asked); 'unavailable' is a refusal or a reply that did not
 * read: either way the rest of the screen is unaffected.
 */
type AutonomyView = { kind: 'loading' } | { kind: 'unsupported' } | { kind: 'unavailable' } | { kind: 'ok'; summary: AutonomySummary };

function ServerDetails({ serverInfo, autonomy }: Props) {
  const [info, setInfo] = useState<ServerInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [levels, setLevels] = useState<AutonomyView | null>(null);

  useEffect(() => {
    if (!serverInfo) return;
    let current = true;
    async function load(request: ServerInfoActions['serverInfo']) {
      setBusy(true);
      setError(null);
      try {
        const result = await request();
        if (!current) return;
        setInfo(result);
        // Read-only and after /server: its version says whether /autonomy exists.
        if (autonomy) {
          setLevels({ kind: 'loading' });
          autonomy(result.version).then(
            (summary) => { if (current) setLevels(summary === null ? { kind: 'unsupported' } : { kind: 'ok', summary }); },
            () => { if (current) setLevels({ kind: 'unavailable' }); },
          );
        }
      } catch (reason) {
        if (!current) return;
        setInfo(null);
        setLevels(null);
        setError(reason instanceof ServerInfoRequestError ? reason.message : notConnected);
      } finally {
        if (current) setBusy(false);
      }
    }
    void load(serverInfo);
    return () => { current = false; };
  }, [serverInfo, autonomy, refresh]);

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <View style={styles.heading}>
        <Text accessibilityRole="header" style={styles.title}>{serverInfo && info ? info.name : 'SERVER INFO'}</Text>
        {serverInfo && (
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => setRefresh(n => n + 1)}
            style={styles.secondary}
          >
            <Text style={styles.secondaryText}>REFRESH</Text>
          </Pressable>
        )}
      </View>
      {busy && <Text accessibilityLiveRegion="polite" style={styles.muted}>LOADING...</Text>}
      {(!serverInfo || error) && <Text accessibilityRole="alert" style={styles.error}>{serverInfo ? error : notConnected}</Text>}
      {serverInfo && info && (
        <>
          <View style={styles.card}>
            <Row label="Version" value={info.version} />
            <Row label="Platform" value={info.platform + ' / ' + info.arch} />
            <Row label="Up for" value={formatUptime(info.uptimeSeconds)} />
            <Row label="Model" value={info.model.provider + ' / ' + info.model.name} />
            <Row label="Plan" value={info.plan.tier.toUpperCase()} />
            <Text style={styles.usage}>{formatPlan(info.plan)}</Text>
          </View>

          <Text accessibilityRole="header" style={styles.label}>AGENTS</Text>
          <View style={styles.card}>
            <Row label="Supervisor" value={info.agents.supervisor} />
            <Row label="Machine Peer" value={info.agents.machinePeer} />
            <Row label="Monitor" value={info.agents.monitor} />
            <Row label="MCP Guy" value={info.agents.mcpGuy} />
          </View>

          {levels !== null && <AutonomyCard view={levels} />}

          <Text accessibilityRole="header" style={styles.label}>INTEGRATIONS</Text>
          <View style={styles.card}>
            {info.integrations.length === 0 && <Text style={styles.value}>None</Text>}
            {info.integrations.map((name, index) => <Text key={index} style={styles.value}>{name}</Text>)}
          </View>
          <View style={styles.card}>
            <Row label="Slack" value={info.slack} />
            <Row label="Telegram" value={info.telegram} />
            <Row label="Dashboard" value={info.dashboard.enabled} />
            <Row label="Terminal" value={info.dashboard.terminal} />
          </View>

          <View style={styles.id}>
            <Text style={styles.label}>SERVER ID</Text>
            <Text selectable style={styles.muted}>{info.serverId}</Text>
          </View>
        </>
      )}
    </ScrollView>
  );
}

function AutonomyCard({ view }: { view: AutonomyView }) {
  return (
    <>
      <Text accessibilityRole="header" style={styles.label}>AUTONOMY</Text>
      <View style={styles.card} testID="autonomy-card">
        {view.kind === 'loading' && <Text style={styles.muted}>LOADING...</Text>}
        {view.kind === 'unsupported' && <Text style={styles.muted}>This server version does not report autonomy levels.</Text>}
        {view.kind === 'unavailable' && <Text style={styles.muted}>Autonomy levels are unavailable right now.</Text>}
        {view.kind === 'ok' && (
          <>
            <Row label="Everything else" value={view.summary.invalid ? 'L1 suggest (autonomy.json invalid)' : view.summary.defaultLevel} />
            {view.summary.entries.map((entry, index) => (
              <Row key={index} label={entry.service + ' / ' + entry.action} value={entry.level + ' ' + entry.name + (entry.via === 'earned_trust' ? ' (earned)' : '')} />
            ))}
            {view.summary.pending > 0 && (
              <Text style={styles.muted}>{view.summary.pending + (view.summary.pending === 1 ? ' raise waits' : ' raises wait') + ' for an admin.'}</Text>
            )}
            <Text style={styles.muted}>Read-only. Destructive actions always ask. Raising a level is an admin action in chat or the CLI, with step-up.</Text>
          </>
        )}
      </View>
    </>
  );
}

function Row({ label, value }: { label: string; value: string | boolean }) {
  const text = typeof value === 'string' ? value : value ? 'ON' : 'OFF';
  return (
    <View accessible accessibilityLabel={label + ', ' + text} style={styles.row}>
      <Text style={styles.key}>{label}</Text>
      <Text style={[styles.value, styles.right, value === true && styles.on]}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  content: { padding: 16, gap: 16 },
  heading: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  title: { flex: 1, color: '#fff', fontFamily: 'SpaceMono', fontSize: 18 },
  secondary: { borderRadius: 8, borderWidth: 1, borderColor: '#333', padding: 10 },
  secondaryText: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 11 },
  label: { color: '#999', fontFamily: 'SpaceMono', fontSize: 10, letterSpacing: 2 },
  card: { backgroundColor: '#0a0a0a', borderRadius: 10, borderWidth: 1, borderColor: '#1a1a1a', padding: 16, gap: 12 },
  row: { flexDirection: 'row', alignItems: 'baseline', gap: 12 },
  key: { maxWidth: '45%', color: '#aaa', fontFamily: 'SpaceMono', fontSize: 12 },
  value: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 13 },
  right: { flex: 1, textAlign: 'right' },
  on: { color: '#4eff91' },
  usage: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 12, textAlign: 'right' },
  id: { gap: 6 },
  muted: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 11 },
  error: { color: '#ff4e4e', fontFamily: 'SpaceMono', fontSize: 12 },
});
