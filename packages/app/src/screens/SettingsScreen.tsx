import { ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { useSettingsStore } from '../stores/settingsStore';
import type { AppSettings } from '../lib/settings';

const ROWS: { key: keyof AppSettings; title: string; detail: string }[] = [
  {
    key: 'voice',
    title: 'Voice commands',
    detail: 'A mic button on the command screen. Speech becomes text on this phone and fills the command box; ' +
      'nothing is sent until you tap send. No audio is stored or sent. Voice never approves anything.',
  },
  {
    key: 'statusNotification',
    title: 'Status notification',
    detail: 'An ongoing "Vigyl status" notification with the server state and any deploy in progress. ' +
      'Android shows it on a paired Wear OS watch too. Its one action refreshes the status.',
  },
  {
    key: 'widgetData',
    title: 'Home-screen widget data',
    detail: 'Lets the Vigyl widget show the server name, up or down, the last check and deploys. ' +
      'The widget never holds your device secret and runs nothing; a tap opens the app.',
  },
];

export function SettingsScreen() {
  const settings = useSettingsStore();
  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      {ROWS.map(row => (
        <View key={row.key} style={styles.row}>
          <View style={styles.text}>
            <Text style={styles.title}>{row.title}</Text>
            <Text style={styles.detail}>{row.detail}</Text>
          </View>
          <Switch
            accessibilityLabel={row.title}
            value={settings[row.key]}
            onValueChange={value => { void settings.set(row.key, value); }}
            disabled={!settings.loaded}
            trackColor={{ false: '#1a1a1a', true: '#4eff91' }}
            thumbColor="#fff"
          />
        </View>
      ))}
      <Text style={styles.note}>
        Approval notifications always offer Deny and Approve on phone. Approve opens the app and asks for your
        fingerprint or passcode; a watch alone can never approve.
      </Text>
      {settings.lastError !== null && <Text accessibilityRole="alert" style={styles.error}>{settings.lastError}</Text>}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  content: { padding: 16, gap: 16 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, borderBottomWidth: 1, borderBottomColor: '#1a1a1a', paddingBottom: 16 },
  text: { flex: 1 },
  title: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 14, marginBottom: 6 },
  detail: { color: '#888', fontFamily: 'SpaceMono', fontSize: 12, lineHeight: 18 },
  note: { color: '#888', fontFamily: 'SpaceMono', fontSize: 12, lineHeight: 18 },
  error: { color: '#ff4e4e', fontFamily: 'SpaceMono', fontSize: 12 },
});
