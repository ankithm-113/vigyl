import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import type { Metric, MetricsActions, MetricsResult } from '../lib/metricsProtocol';

const colors: Record<Metric['status'], string> = {
  ok: '#4eff91', warn: '#ffd24e', critical: '#ff4e4e', unknown: '#999',
};

function localTime(timestamp: string): string {
  const date = new Date(timestamp);
  return [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
}

export function MetricsWidget({ metrics }: MetricsActions) {
  const focused = useIsFocused();
  const [result, setResult] = useState<MetricsResult | null>(null);
  const [busy, setBusy] = useState(false);
  const hidden = result === 'not_configured';
  const active = useRef(false);
  const pending = useRef(false);

  const refresh = useCallback(async () => {
    if (!active.current || pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      setResult(await metrics());
    } catch {
      setResult('unavailable');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }, [metrics]);

  useEffect(() => {
    if (!focused || hidden) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    function stop() {
      active.current = false;
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    }
    function onState(state: typeof AppState.currentState) {
      if (state !== 'active') return stop();
      if (active.current) return;
      active.current = true;
      void refresh();
      timer = setInterval(refresh, 60_000);
    }
    const subscription = AppState.addEventListener('change', onState);
    onState(AppState.currentState);
    return () => {
      stop();
      subscription.remove();
    };
  }, [focused, hidden, refresh]);

  if (hidden) return null;
  const unavailable = result === 'unavailable';
  const snapshot = result && !unavailable ? result : null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={unavailable ? 'Retry loading metrics' : 'Refresh metrics'}
      accessibilityState={{ busy }}
      disabled={busy}
      onPress={refresh}
      style={styles.card}
    >
      <View style={styles.row}>
        <Text style={styles.title}>METRICS</Text>
        <Text style={styles.action}>{busy ? 'LOADING...' : unavailable ? 'RETRY' : 'REFRESH'}</Text>
      </View>
      {unavailable && <Text style={styles.muted}>Metrics unavailable</Text>}
      {snapshot && (
        <>
          {snapshot.metrics.map(({ name, value, unit, status }, index) => (
            <View key={index} style={styles.row}>
              <Text style={styles.name}>{name}</Text>
              <Text style={styles.value}>{value === null ? '—' : String(value) + unit}</Text>
              <Text style={[styles.status, { color: colors[status] }]}>{status.toUpperCase()}</Text>
            </View>
          ))}
          <Text style={styles.muted}>updated {localTime(snapshot.fetchedAt)}</Text>
        </>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    marginTop: 24, backgroundColor: '#0a0a0a', borderRadius: 12,
    padding: 16, borderWidth: 1, borderColor: '#1a1a1a', gap: 12,
  },
  row: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  title: { flex: 1, color: '#fff', fontFamily: 'SpaceMono', fontSize: 12, letterSpacing: 2 },
  action: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 11 },
  name: { flex: 1, color: '#aaa', fontFamily: 'SpaceMono', fontSize: 12 },
  value: { maxWidth: '42%', color: '#fff', fontFamily: 'SpaceMono', fontSize: 13, textAlign: 'right' },
  status: { minWidth: 52, fontFamily: 'SpaceMono', fontSize: 10, textAlign: 'right' },
  muted: { color: '#999', fontFamily: 'SpaceMono', fontSize: 11 },
});
