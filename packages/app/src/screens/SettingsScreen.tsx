import { ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { useSettingsStore } from '../stores/settingsStore';
import type { AppSettings } from '../lib/settings';
import { useMobileSettingsStore } from '../stores/mobileSettingsStore';
import { MAX_SAVED_CHECKS, READ_CHECKS } from '../lib/shortcuts';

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
    detail: 'An ongoing "Vigyl status" notification with the server state and any deploy in progress, ' +
      'also on the lock screen and a paired Wear OS watch. Its actions are read-only: refresh, open, health.',
  },
  {
    key: 'widgetData',
    title: 'Home-screen widget data',
    detail: 'Lets the Vigyl widget show the server name, up or down, the last check and deploys. ' +
      'The widget never holds your device secret and runs nothing; a tap opens the app.',
  },
  {
    key: 'voiceAgent',
    title: 'Voice agent (read aloud)',
    detail: 'Hands-free on the inbox screen: ask for status, alerts or the inbox and hear the answer. ' +
      'Anything else becomes a card you send with a tap and your fingerprint. It never approves or denies anything.',
  },
  {
    key: 'glance',
    title: 'Glance mode (watch and car)',
    detail: 'The status notification shows one line, such as "Up · 2 need you", and one action: Refresh. ' +
      'Nothing on a watch or a car can approve, deny or run anything.',
  },
];

export function SettingsScreen() {
  const settings = useSettingsStore();
  const mobile = useMobileSettingsStore();
  const toggleCheck = (id: string, on: boolean) => {
    const next = on ? [...mobile.savedChecks.filter(c => c !== id), id] : mobile.savedChecks.filter(c => c !== id);
    void mobile.setSavedChecks(next);
  };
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
      <View style={styles.row}>
        <View style={styles.text}>
          <Text style={styles.title}>Low-bandwidth mode</Text>
          <Text style={styles.detail}>
            For weak connections: results arrive as their first and last lines with a count. Tap FULL LOG on a
            result to load all of it. Set it by hand; Vigyl does not switch it for you.
          </Text>
        </View>
        <Switch
          accessibilityLabel="Low-bandwidth mode"
          value={mobile.lowBandwidth}
          onValueChange={value => { void mobile.setLowBandwidth(value); }}
          disabled={!mobile.loaded}
          trackColor={{ false: '#1a1a1a', true: '#4eff91' }}
          thumbColor="#fff"
        />
      </View>
      <Text style={styles.section}>SHORTCUTS (READ-ONLY CHECKS)</Text>
      <Text style={styles.detail}>
        Long-press the Vigyl icon, or ask the assistant ("Hey Google, open health in Vigyl"). Shortcuts only run
        these checks; they can never change anything or approve. Up to {MAX_SAVED_CHECKS}.
      </Text>
      {READ_CHECKS.map(check => {
        const on = mobile.savedChecks.includes(check.id);
        return (
          <View key={check.id} style={styles.row}>
            <View style={styles.text}>
              <Text style={styles.title}>{check.title}</Text>
            </View>
            <Switch
              accessibilityLabel={'Shortcut: ' + check.title}
              value={on}
              onValueChange={value => toggleCheck(check.id, value)}
              disabled={!mobile.loaded || (!on && mobile.savedChecks.length >= MAX_SAVED_CHECKS)}
              trackColor={{ false: '#1a1a1a', true: '#4eff91' }}
              thumbColor="#fff"
            />
          </View>
        );
      })}
      <Text style={styles.note}>
        Approval notifications show the command, the server and why it needs approval (secrets hidden), with Deny
        and Approve on phone. Approve opens the app and asks for your fingerprint or passcode; a watch alone can
        never approve.
      </Text>
      {mobile.lastError !== null && <Text accessibilityRole="alert" style={styles.error}>{mobile.lastError}</Text>}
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
  section: { color: '#666', fontFamily: 'SpaceMono', fontSize: 10, letterSpacing: 2, marginTop: 8 },
  error: { color: '#ff4e4e', fontFamily: 'SpaceMono', fontSize: 12 },
});
