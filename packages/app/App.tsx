import { StatusBar } from 'expo-status-bar';
import { StyleSheet, Text, View } from 'react-native';

// Day 1 placeholder. Navigation and the four tabs (CMD / AGENTS / HISTORY / SERVERS)
// arrive with the guide's Day 7; the SpaceMono font is loaded with the screens.
export default function App() {
  return (
    <View style={styles.container}>
      <Text style={styles.title}>VIGYL</Text>
      <Text style={styles.subtitle}>v0.3.0 · not connected</Text>
      <StatusBar style="light" />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000',
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: { color: '#fff', fontSize: 18, letterSpacing: 4 },
  subtitle: { color: '#444', fontSize: 11, marginTop: 8 },
});
