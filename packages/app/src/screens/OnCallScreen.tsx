import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { OnCallRequestError, type OnCallActions, type OnCallSnapshot, type ShiftView } from '../lib/oncallProtocol';
import { useConnectionStore } from '../stores/connectionStore';
import { useWorkspaceStore } from '../stores/workspaceStore';

const notConnected = 'Not connected to the server.';
const local = (iso: string) => new Date(iso).toLocaleString();

function toUTC(input: string): string {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2}) ([0-9]{2}):([0-9]{2})$/.exec(input);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const date = new Date(year, month, day, hour, minute);
    // Local constructors roll invalid dates and skipped daylight-saving hours forward.
    if (date.getFullYear() === year && date.getMonth() === month && date.getDate() === day &&
        date.getHours() === hour && date.getMinutes() === minute) return date.toISOString();
  }
  throw new OnCallRequestError('Enter a valid local date and time as YYYY-MM-DD HH:mm.');
}

export function OnCallScreen(props: Partial<OnCallActions>) {
  const activeId = useWorkspaceStore(s => s.activeId);
  const connectionId = useConnectionStore(s => s.connectionId);
  const connected = useConnectionStore(s => s.connected);
  // Drop drafts, confirmations and late replies when the active connection changes.
  return <Schedule key={[activeId, connectionId, connected].join(':')} {...props} />;
}

function Schedule({ oncall, addShift, removeShift }: Partial<OnCallActions>) {
  const [snapshot, setSnapshot] = useState<OnCallSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [device, setDevice] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');

  function reset() {
    setAdding(false);
    setConfirm(null);
    setDevice('');
    setStart('');
    setEnd('');
    setError(null);
  }

  const run = useCallback(async (request: () => Promise<OnCallSnapshot>, success?: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      setSnapshot(await request());
      setNotice(success ?? null);
      reset();
    } catch (reason) {
      if (reason instanceof OnCallRequestError) {
        setError(reason.message);
      } else {
        reset();
        setSnapshot(null);
        setError(notConnected);
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (oncall) void run(oncall);
  }, [oncall, run]);

  function save() {
    if (!snapshot?.isAdmin || !addShift) return;
    void run(() => {
      if (!snapshot.members.some(m => m.deviceId === device)) throw new OnCallRequestError('Choose a member.');
      const from = toUTC(start);
      const until = toUTC(end);
      if (until <= from) throw new OnCallRequestError('End must be after start.');
      return addShift(device, from, until);
    }, 'Shift added.');
  }

  const alert = error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>;

  function row(shift: ShiftView, current = false) {
    const when = current ? 'Until ' + local(shift.end) : local(shift.start) + ' – ' + local(shift.end);
    return (
      <View key={shift.id} style={styles.row}>
        <View style={styles.line}>
          <View style={styles.info}>
            <Text style={styles.name}>{shift.name}</Text>
            {shift.you && <Text style={styles.you}>YOU</Text>}
            <Text style={styles.muted}>{when}</Text>
          </View>
          {snapshot?.isAdmin && removeShift && !adding && !confirm && (
            <Pressable accessibilityRole="button" accessibilityLabel={'Remove ' + shift.name + ' ' + when}
              disabled={busy} style={styles.secondary} onPress={() => { setError(null); setConfirm(shift.id); }}>
              <Text style={styles.error}>REMOVE</Text>
            </Pressable>
          )}
        </View>
        {snapshot?.isAdmin && removeShift && confirm === shift.id && (
          <>
            <Text style={styles.name}>Remove this shift for {shift.name}?</Text>
            {alert}
            <View style={styles.line}>
              <Pressable accessibilityRole="button" disabled={busy} onPress={reset} style={styles.secondary}>
                <Text style={styles.button}>CANCEL</Text>
              </Pressable>
              <Pressable accessibilityRole="button" disabled={busy} style={styles.secondary}
                onPress={() => void run(() => removeShift(shift.id), 'Shift removed.')}>
                <Text style={styles.error}>CONFIRM REMOVE</Text>
              </Pressable>
            </View>
          </>
        )}
      </View>
    );
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets>
      <View style={styles.line}>
        <Text accessibilityRole="header" style={styles.title}>On call now</Text>
        {oncall && (
          <Pressable accessibilityRole="button" disabled={busy || adding || !!confirm}
            onPress={() => void run(oncall)} style={styles.secondary}>
            <Text style={styles.button}>REFRESH</Text>
          </Pressable>
        )}
      </View>
      {busy && <Text accessibilityLiveRegion="polite" style={styles.muted}>LOADING...</Text>}
      {!oncall && <Text accessibilityRole="alert" style={styles.error}>{notConnected}</Text>}
      {!adding && !confirm && alert}
      {!adding && !confirm && notice && <Text accessibilityLiveRegion="polite" style={styles.you}>{notice}</Text>}
      {oncall && snapshot && (
        <>
          <View style={styles.card}>
            {snapshot.current ? row(snapshot.current, true) : <Text style={styles.name}>Nobody is on call</Text>}
          </View>
          <Text style={styles.muted}>All times are local to this phone.</Text>
          {snapshot.isAdmin && addShift && !confirm && (adding ? (
            <View style={styles.card}>
              <Text accessibilityRole="header" style={styles.label}>MEMBER</Text>
              <View style={styles.choices}>
                {snapshot.members.map(m => (
                  <Pressable key={m.deviceId} accessibilityRole="radio" accessibilityState={{ checked: device === m.deviceId }}
                    disabled={busy} onPress={() => setDevice(m.deviceId)}
                    style={[styles.secondary, device === m.deviceId && styles.selected]}>
                    <Text style={device === m.deviceId ? styles.you : styles.button}>
                      {m.name}
                      {snapshot.members.some(other => other.name === m.name && other.deviceId !== m.deviceId)
                        ? ' · ' + m.deviceId.slice(-6) : ''}
                    </Text>
                  </Pressable>
                ))}
              </View>
              <Text style={styles.label}>START · YYYY-MM-DD HH:mm</Text>
              <TextInput accessibilityLabel="Start" value={start} onChangeText={setStart} style={styles.input}
                placeholder="YYYY-MM-DD HH:mm" placeholderTextColor="#888" autoCorrect={false} editable={!busy} />
              <Text style={styles.label}>END · YYYY-MM-DD HH:mm</Text>
              <TextInput accessibilityLabel="End" value={end} onChangeText={setEnd} style={styles.input}
                placeholder="YYYY-MM-DD HH:mm" placeholderTextColor="#888" autoCorrect={false} editable={!busy} />
              {alert}
              <View style={styles.line}>
                <Pressable accessibilityRole="button" disabled={busy} onPress={reset} style={styles.secondary}>
                  <Text style={styles.button}>CANCEL</Text>
                </Pressable>
                <Pressable accessibilityRole="button" disabled={busy} onPress={save} style={styles.primary}>
                  <Text style={styles.primaryText}>SAVE SHIFT</Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <Pressable accessibilityRole="button" disabled={busy} style={styles.primary}
              onPress={() => { setError(null); setAdding(true); }}>
              <Text style={styles.primaryText}>ADD SHIFT</Text>
            </Pressable>
          ))}
          <Text accessibilityRole="header" style={styles.label}>UPCOMING · NEXT 30 DAYS</Text>
          {snapshot.upcoming.length === 0 && <Text style={styles.muted}>No upcoming shifts</Text>}
          {snapshot.upcoming.map(shift => row(shift))}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  content: { padding: 16, gap: 16 },
  line: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' },
  title: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 18 },
  card: { backgroundColor: '#0a0a0a', borderRadius: 10, borderWidth: 1, borderColor: '#1a1a1a', padding: 16, gap: 12 },
  label: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 11, letterSpacing: 1 },
  row: { gap: 10, paddingVertical: 8 },
  info: { flex: 1, gap: 4 },
  name: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 15 },
  muted: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 12 },
  you: { color: '#4eff91', fontFamily: 'SpaceMono-Bold', fontSize: 12 },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  selected: { borderColor: '#4eff91' },
  input: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 14, padding: 12, borderWidth: 1, borderColor: '#333', borderRadius: 8 },
  error: { color: '#ff4e4e', fontFamily: 'SpaceMono', fontSize: 12 },
  secondary: { borderRadius: 8, borderWidth: 1, borderColor: '#333', padding: 12 },
  button: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 12 },
  primary: { backgroundColor: '#fff', borderRadius: 12, padding: 14, alignItems: 'center' },
  primaryText: { color: '#000', fontFamily: 'SpaceMono-Bold', fontSize: 13 },
});
