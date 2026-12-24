import { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { StackNavigationProp } from '@react-navigation/stack';
import type { WorkspacesStackParamList } from '../navigation';
import { redeemInvite, redeemNeedsConsent } from '../lib/inviteRedeem';
import { validateEndpoint } from '../lib/storage';
import { secureRandomBytes } from '../lib/random';
import { newWorkspaceId, validateWorkspaceDraft, type DraftField, type FieldErrors, type WorkspaceDraft } from '../lib/workspaceForm';
import { useWorkspaceStore } from '../stores/workspaceStore';

const emptyDraft: WorkspaceDraft = { name: '', host: '', port: '', deviceId: '', secret: '' };
type FormField = DraftField | 'yourName' | 'token';
type FormErrors = FieldErrors & Partial<Record<'yourName' | 'token', string>>;
const fields: { key: FormField; label: string; placeholder: string }[] = [
  { key: 'name', label: 'NAME', placeholder: 'My Production Server' },
  { key: 'host', label: 'HOST', placeholder: '192.168.1.100' },
  { key: 'port', label: 'PORT', placeholder: '8472' },
  { key: 'deviceId', label: 'DEVICE ID', placeholder: 'Device ID' },
  { key: 'secret', label: 'SECRET', placeholder: 'Device secret' },
  { key: 'relayUrl', label: 'RELAY (OPTIONAL)', placeholder: 'wss://relay.vigyl.dev' },
  { key: 'relayServerId', label: 'RELAY SERVER ID', placeholder: 'From vigyl relay status' },
];

const inviteFields: typeof fields = [
  ...fields.slice(0, 3),
  { key: 'yourName', label: 'YOUR NAME', placeholder: 'My phone' },
  { key: 'token', label: 'INVITE TOKEN', placeholder: 'vgi_...' },
];

interface Props {
  navigation: Pick<StackNavigationProp<WorkspacesStackParamList, 'AddWorkspace'>, 'goBack'>;
}

export function AddWorkspaceScreen({ navigation }: Props) {
  const [draft, setDraft] = useState<WorkspaceDraft>({ ...emptyDraft, port: '8472' });
  const [errors, setErrors] = useState<FormErrors>({});
  const [mode, setMode] = useState<'device' | 'invite'>('device');
  const [yourName, setYourName] = useState('');
  const [token, setToken] = useState('');
  const [consentedHost, setConsentedHost] = useState<string | null>(null);
  const [needsConsent, setNeedsConsent] = useState(false);
  const mounted = useRef(true);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const addWorkspace = useWorkspaceStore(s => s.addWorkspace);

  useEffect(() => {
    mounted.current = true;
    // The token is local to this mounted form. Do not restore it from a
    // late response or navigate again if the user has already left.
    return () => { mounted.current = false; };
  }, []);

  function switchMode(next: typeof mode) {
    if (inFlight.current || next === mode) return;
    setMode(next);
    setToken('');
    setDraft(previous => ({ ...previous, secret: '' }));
    setConsentedHost(null);
    setNeedsConsent(false);
    setErrors({});
    setSaveError(null);
  }

  function changeField(key: FormField, value: string) {
    if (inFlight.current) return;
    if (key === 'token') setToken(value);
    else if (key === 'yourName') setYourName(value);
    else setDraft(previous => ({ ...previous, [key]: value }));
    if (key === 'host') {
      setConsentedHost(null);
      setNeedsConsent(false);
    }
    setErrors(previous => ({ ...previous, [key]: undefined }));
  }

  function cancelConsent() {
    if (inFlight.current) return;
    setNeedsConsent(false);
    setConsentedHost(null);
    setToken('');
  }

  async function submitInvite(confirmed = false) {
    if (inFlight.current) return;
    setSaveError(null);
    const name = draft.name.trim();
    const host = draft.host.trim();
    const portText = draft.port.trim();
    const port = /^[0-9]{1,5}$/.test(portText) ? Number(portText) : NaN;
    const fieldErrors: FormErrors = {};
    if (!name) fieldErrors.name = 'Give the server a name.';
    else if (name.length > 40) fieldErrors.name = 'Keep the name under 40 characters.';
    if (!host) fieldErrors.host = 'Enter the server address, e.g. 192.168.1.20.';
    else {
      try {
        validateEndpoint(host, 8472);
      } catch {
        fieldErrors.host = 'Use a hostname or IP address only, without ws://, a port or a path.';
      }
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) fieldErrors.port = 'Port must be a whole number from 1 to 65535.';
    if (!yourName.trim()) fieldErrors.yourName = 'Enter your name.';
    if (!token.trim()) fieldErrors.token = 'Paste the invite token.';
    setErrors(fieldErrors);
    if (Object.keys(fieldErrors).length) return;

    const plaintextConfirmed = confirmed || consentedHost === host;
    if (confirmed) setConsentedHost(host);
    setNeedsConsent(false);
    inFlight.current = true;
    setSaving(true);
    try {
      const result = await redeemInvite({ host, port, token: token.trim(), name: yourName.trim(), plaintextConfirmed });
      if (!result.ok) {
        if (!mounted.current) return;
        if (result.needsConsent) {
          setNeedsConsent(true);
        } else {
          setToken('');
          setSaveError(result.reason);
        }
        return;
      }
      if (mounted.current) setToken('');
      await addWorkspace({
        id: newWorkspaceId(secureRandomBytes), name, host, port, deviceId: result.deviceId,
        ...(plaintextConfirmed && redeemNeedsConsent(host) ? { plaintextConfirmedHost: host } : {}),
      }, result.secret);
      if (mounted.current) navigation.goBack();
    } catch {
      if (mounted.current) {
        setToken('');
        setSaveError('Could not connect or save server. Ask for a new invite and try again.');
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  async function submit() {
    if (inFlight.current) return;
    setSaveError(null);
    const result = validateWorkspaceDraft(draft);
    if (!result.ok) {
      setErrors(result.errors);
      return;
    }
    setErrors({});
    // Guard the interval before the disabled state is rendered, too.
    inFlight.current = true;
    setSaving(true);
    try {
      await addWorkspace({ id: newWorkspaceId(secureRandomBytes), ...result.workspace }, result.secret);
    } catch {
      setDraft(previous => ({ ...previous, secret: '' }));
      setSaveError('Could not save server. Enter the secret again and retry.');
      return;
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
    setDraft(emptyDraft);
    navigation.goBack();
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Text accessibilityRole="header" style={styles.title}>ADD SERVER</Text>
      <View style={styles.modes}>
        {(['device', 'invite'] as const).map(value => (
          <Pressable key={value} accessibilityRole="button" accessibilityState={{ selected: mode === value }}
            disabled={saving} onPress={() => switchMode(value)} style={[styles.modeButton, mode === value && styles.selectedMode]}>
            <Text style={styles.modeText}>{value === 'device' ? 'DEVICE KEY' : 'INVITE TOKEN'}</Text>
          </Pressable>
        ))}
      </View>
      <View style={styles.form}>
        {(mode === 'device' ? fields : inviteFields).map(({ key, label, placeholder }) => (
          <View key={key}>
            {key === 'deviceId' && (
              <Text style={styles.hint}>Run {'`vigyl device add`'} on the server and paste what it prints.</Text>
            )}
            <Text style={styles.label}>{label}</Text>
            <TextInput
              accessibilityLabel={label}
              style={styles.input}
              value={key === 'token' ? token : key === 'yourName' ? yourName : draft[key]}
              onChangeText={value => changeField(key, value)}
              placeholder={placeholder}
              placeholderTextColor="#444"
              keyboardType={key === 'port' ? 'number-pad' : 'default'}
              autoCorrect={false}
              autoCapitalize="none"
              autoComplete="off"
              secureTextEntry={key === 'secret'}
              // Keep the device id and secret out of password managers: iOS
              // offers "Save Password?" for a masked field, which would sync the
              // secret off the phone through iCloud Keychain.
              textContentType={key === 'secret' || key === 'deviceId' || key === 'token' ? 'none' : undefined}
              importantForAutofill={key === 'secret' || key === 'deviceId' || key === 'token' ? 'no' : 'auto'}
              editable={!saving}
            />
            {errors[key] && <Text accessibilityRole="alert" style={styles.error}>{errors[key]}</Text>}
          </View>
        ))}
        {saveError && <Text accessibilityRole="alert" style={styles.error}>{saveError}</Text>}
      </View>
      {mode === 'invite' && needsConsent && (
        <View style={styles.consent}>
          <Text style={styles.consentTitle}>Not encrypted</Text>
          <Text style={styles.hint}>
            {draft.host.trim()} is on your network, and the connection to it is plain HTTP with no encryption.
            The invite token and this device's secret cross the network unencrypted.
          </Text>
          <Text style={styles.hint}>Connect only on a network you trust.</Text>
          <Pressable accessibilityRole="button" disabled={saving} style={styles.button} onPress={() => { void submitInvite(true); }}>
            <Text style={styles.buttonText}>SEND OVER PLAIN HTTP</Text>
          </Pressable>
          <Pressable accessibilityRole="button" disabled={saving} onPress={cancelConsent} style={styles.modeButton}>
            <Text style={styles.modeText}>CANCEL</Text>
          </Pressable>
        </View>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ busy: saving }}
        disabled={saving || (mode === 'invite' && needsConsent)}
        style={[styles.button, (saving || needsConsent) && styles.buttonDisabled]}
        onPress={() => { void (mode === 'invite' ? submitInvite() : submit()); }}
      >
        <Text style={styles.buttonText}>{saving ? 'SAVING...' : 'CONNECT SERVER'}</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  content: { flexGrow: 1, padding: 20 },
  title: { fontFamily: 'SpaceMono', fontSize: 18, letterSpacing: 2, color: '#fff' },
  modes: { flexDirection: 'row', gap: 8, marginTop: 16 },
  modeButton: { flex: 1, borderRadius: 8, borderWidth: 1, borderColor: '#333', paddingVertical: 12, alignItems: 'center' },
  selectedMode: { backgroundColor: '#1a1a1a', borderColor: '#fff' },
  modeText: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 11 },
  consent: { backgroundColor: '#0a0a0a', borderWidth: 1, borderColor: '#333', borderRadius: 10, padding: 16, gap: 8, marginBottom: 16 },
  consentTitle: { color: '#fff', fontFamily: 'SpaceMono-Bold', fontSize: 14 },
  form: { gap: 16, marginTop: 16, marginBottom: 24 },
  label: { color: '#888', fontFamily: 'SpaceMono', fontSize: 10, letterSpacing: 2, marginBottom: 8 },
  hint: { color: '#888', fontFamily: 'SpaceMono', fontSize: 11, marginBottom: 12 },
  input: {
    backgroundColor: '#0a0a0a', borderRadius: 10, borderWidth: 1, borderColor: '#1a1a1a',
    color: '#fff', fontFamily: 'SpaceMono', fontSize: 14, padding: 14,
  },
  error: { color: '#ff4e4e', fontFamily: 'SpaceMono', fontSize: 11, marginTop: 6 },
  button: {
    marginTop: 'auto', backgroundColor: '#fff', borderRadius: 12,
    paddingVertical: 16, alignItems: 'center',
  },
  buttonDisabled: { opacity: 0.5 },
  buttonText: { color: '#000', fontFamily: 'SpaceMono-Bold', fontSize: 13 },
});
