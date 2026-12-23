import { useCallback, useEffect, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { TeamRequestError, type InviteToken, type TeamActions, type TeamMemberView, type TeamSnapshot } from '../lib/teamProtocol';
import { useWorkspaceStore } from '../stores/workspaceStore';

const notConnected = 'Not connected to the server.';

function lastSeen(value?: string): string {
  if (!value) return 'never';
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 60_000));
  if (minutes === 0) return 'just now';
  if (minutes < 60) return minutes + 'm ago';
  if (minutes < 1440) return Math.floor(minutes / 60) + 'h ago';
  return Math.floor(minutes / 1440) + 'd ago';
}

interface TeamProps {
  team?: TeamActions;
  openOnCall?: () => void;
}

export function TeamScreen(props: TeamProps) {
  const activeId = useWorkspaceStore(s => s.activeId);
  // TeamActions follows the active server; never carry one server's rows or
  // invite into another server's screen.
  return <TeamDetails key={activeId} {...props} />;
}

function TeamDetails({ team, openOnCall }: TeamProps) {
  const [snapshot, setSnapshot] = useState<TeamSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [invite, setInvite] = useState<InviteToken | null>(null);
  const [confirm, setConfirm] = useState<TeamMemberView | null>(null);
  const generation = useRef(0);
  const inFlight = useRef(false);

  const run = useCallback(async (action: () => Promise<void>) => {
    if (inFlight.current) return;
    const current = generation.current;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (reason) {
      if (generation.current !== current) return;
      setError(reason instanceof TeamRequestError ? reason.message : notConnected);
      if (!(reason instanceof TeamRequestError)) setSnapshot(null);
    } finally {
      if (generation.current === current) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }, []);

  const refresh = useCallback(() => {
    if (!team) return;
    const current = generation.current;
    setConfirm(null);
    void run(async () => {
      const next = await team.team();
      if (generation.current === current) setSnapshot(next);
    });
  }, [team, run]);

  useEffect(() => {
    setSnapshot(null);
    setInvite(null);
    setConfirm(null);
    setError(null);
    setBusy(false);
    refresh();
    return () => {
      generation.current++;
      inFlight.current = false;
    };
  }, [refresh]);

  function createInvite() {
    if (!team || !snapshot?.isAdmin || invite) return;
    const current = generation.current;
    setConfirm(null);
    void run(async () => {
      const next = await team.invite();
      if (generation.current === current) setInvite(next);
    });
  }

  function closeInvite() {
    setInvite(null);
    refresh();
  }

  function removeMember() {
    if (!team || !snapshot?.isAdmin || !confirm || confirm.you) return;
    const current = generation.current;
    const deviceId = confirm.deviceId;
    void run(async () => {
      const next = await team.removeMember(deviceId);
      if (generation.current === current) {
        setSnapshot(next);
        setConfirm(null);
      }
    });
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <View style={styles.heading}>
        <Text accessibilityRole="header" style={styles.title}>TEAM</Text>
        {team && (
          <Pressable accessibilityRole="button" disabled={busy || !!invite} onPress={refresh} style={styles.secondary}>
            <Text style={styles.secondaryText}>REFRESH</Text>
          </Pressable>
        )}
      </View>
      {openOnCall && (
        <Pressable accessibilityRole="button" onPress={openOnCall} style={styles.secondary}>
          <Text style={styles.secondaryText}>ON CALL</Text>
        </Pressable>
      )}
      {busy && <Text style={styles.muted}>LOADING...</Text>}
      {(!team || error) && <Text accessibilityRole="alert" style={styles.error}>{team ? error : notConnected}</Text>}
      {team && snapshot && (
        <>
          <View style={styles.card}>
            <Text style={styles.label}>SEATS</Text>
            <Text style={styles.seats}>
              {snapshot.seats.limit === null
                ? snapshot.seats.used + ' used · unlimited'
                : snapshot.seats.used + ' / ' + snapshot.seats.limit}
            </Text>
          </View>
          <Text style={styles.label}>MEMBERS</Text>
          {snapshot.members.map(member => (
            <View key={member.deviceId} style={styles.row}>
              <View style={styles.avatar}><Text style={styles.name}>{member.name[0]?.toUpperCase()}</Text></View>
              <View style={styles.memberInfo}>
                <Text style={styles.name}>{member.name}</Text>
                <View style={styles.badges}>
                  <Text style={styles.muted}>{member.role.toUpperCase()}</Text>
                  {member.you && <Text style={styles.you}>YOU</Text>}
                </View>
                <Text style={styles.muted}>Last seen: {lastSeen(member.lastSeen)}</Text>
              </View>
              {snapshot.isAdmin && !member.you && (
                <Pressable accessibilityRole="button" accessibilityLabel={'Remove ' + member.name} disabled={busy} onPress={() => setConfirm(member)} style={styles.secondary}>
                  <Text style={styles.error}>REMOVE</Text>
                </Pressable>
              )}
            </View>
          ))}
          {confirm && snapshot.isAdmin && (
            <View style={styles.card}>
              <Text style={styles.name}>Remove {confirm.name} from this team?</Text>
              <View style={styles.badges}>
                <Pressable accessibilityRole="button" disabled={busy} onPress={() => setConfirm(null)} style={styles.secondary}>
                  <Text style={styles.secondaryText}>CANCEL</Text>
                </Pressable>
                <Pressable accessibilityRole="button" disabled={busy} onPress={removeMember} style={styles.secondary}>
                  <Text style={styles.error}>CONFIRM REMOVE</Text>
                </Pressable>
              </View>
            </View>
          )}
          <View style={styles.card}>
            <Text style={styles.label}>PENDING INVITES: {snapshot.pendingInvites.length}</Text>
            {snapshot.pendingInvites.map((pending, index) => (
              <Text key={index} style={styles.muted}>Expires: {new Date(pending.expiresAt).toLocaleString()}</Text>
            ))}
          </View>
          {snapshot.isAdmin && (
            <Pressable accessibilityRole="button" disabled={busy || !!invite} onPress={createInvite} style={[styles.primary, busy && styles.disabled]}>
              <Text style={styles.primaryText}>INVITE</Text>
            </Pressable>
          )}
        </>
      )}
      {invite && (
        <Modal testID="invite-modal" visible transparent animationType="slide" onRequestClose={closeInvite}>
          <View style={styles.overlay}>
            <View style={styles.modal}>
              <Text accessibilityRole="header" style={styles.title}>INVITE TOKEN</Text>
              <Text selectable style={styles.token}>{invite.token}</Text>
              <Text style={styles.muted}>Expires: {new Date(invite.expiresAt).toLocaleString()}</Text>
              <Text style={styles.muted}>Your teammate uses Servers tab → Add Server → Invite token.</Text>
              <Pressable accessibilityRole="button" onPress={closeInvite} style={styles.primary}>
                <Text style={styles.primaryText}>DONE</Text>
              </Pressable>
            </View>
          </View>
        </Modal>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  content: { padding: 16, gap: 16 },
  heading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 18, letterSpacing: 2 },
  card: { backgroundColor: '#0a0a0a', borderRadius: 10, borderWidth: 1, borderColor: '#1a1a1a', padding: 16, gap: 8 },
  label: { color: '#888', fontFamily: 'SpaceMono', fontSize: 10, letterSpacing: 2 },
  seats: { color: '#fff', fontFamily: 'SpaceMono-Bold', fontSize: 24 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, borderBottomWidth: 1, borderColor: '#1a1a1a' },
  avatar: { width: 40, height: 40, borderRadius: 20, backgroundColor: '#1a1a1a', alignItems: 'center', justifyContent: 'center' },
  memberInfo: { flex: 1, gap: 4 },
  name: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 14 },
  badges: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  muted: { color: '#888', fontFamily: 'SpaceMono', fontSize: 11 },
  you: { color: '#4eff91', fontFamily: 'SpaceMono-Bold', fontSize: 10 },
  error: { color: '#ff4e4e', fontFamily: 'SpaceMono', fontSize: 12 },
  secondary: { borderRadius: 8, borderWidth: 1, borderColor: '#333', padding: 10 },
  secondaryText: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 11 },
  primary: { backgroundColor: '#fff', borderRadius: 12, paddingVertical: 16, alignItems: 'center' },
  primaryText: { color: '#000', fontFamily: 'SpaceMono-Bold', fontSize: 13 },
  disabled: { opacity: 0.5 },
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.85)', justifyContent: 'center', padding: 16 },
  modal: { backgroundColor: '#0d0d0d', borderRadius: 20, borderWidth: 1, borderColor: '#2a2a2a', padding: 24, gap: 16 },
  token: { color: '#4eff91', fontFamily: 'SpaceMono', fontSize: 14 },
});
