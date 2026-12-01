import { useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { StackNavigationProp } from '@react-navigation/stack';
import type { WorkspacesStackParamList } from '../navigation';
import { secureRandomBytes } from '../lib/random';
import { newWorkspaceId, validateWorkspaceDraft, type DraftField, type FieldErrors, type WorkspaceDraft } from '../lib/workspaceForm';
import { useWorkspaceStore } from '../stores/workspaceStore';

const emptyDraft: WorkspaceDraft = { name: '', host: '', port: '', deviceId: '', secret: '' };
const fields: { key: DraftField; label: string; placeholder: string }[] = [
  { key: 'name', label: 'NAME', placeholder: 'My Production Server' },
  { key: 'host', label: 'HOST', placeholder: '192.168.1.100' },
  { key: 'port', label: 'PORT', placeholder: '8472' },
  { key: 'deviceId', label: 'DEVICE ID', placeholder: 'Device ID' },
  { key: 'secret', label: 'SECRET', placeholder: 'Device secret' },
];

interface Props {
  navigation: Pick<StackNavigationProp<WorkspacesStackParamList, 'AddWorkspace'>, 'goBack'>;
}

export function AddWorkspaceScreen({ navigation }: Props) {
  const [draft, setDraft] = useState<WorkspaceDraft>({ ...emptyDraft, port: '8472' });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const addWorkspace = useWorkspaceStore(s => s.addWorkspace);

  function changeField(key: DraftField, value: string) {
    if (inFlight.current) return;
    setDraft(previous => ({ ...previous, [key]: value }));
    setErrors(previous => ({ ...previous, [key]: undefined }));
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
      <View style={styles.form}>
        {fields.map(({ key, label, placeholder }) => (
          <View key={key}>
            {key === 'deviceId' && (
              <Text style={styles.hint}>Run {'`vigyl device add`'} on the server and paste what it prints.</Text>
            )}
            <Text style={styles.label}>{label}</Text>
            <TextInput
              accessibilityLabel={label}
              style={styles.input}
              value={draft[key]}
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
              textContentType={key === 'secret' || key === 'deviceId' ? 'none' : undefined}
              importantForAutofill={key === 'secret' || key === 'deviceId' ? 'no' : 'auto'}
              editable={!saving}
            />
            {errors[key] && <Text accessibilityRole="alert" style={styles.error}>{errors[key]}</Text>}
          </View>
        ))}
        {saveError && <Text accessibilityRole="alert" style={styles.error}>{saveError}</Text>}
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ busy: saving }}
        disabled={saving}
        style={[styles.button, saving && styles.buttonDisabled]}
        onPress={() => { void submit(); }}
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
