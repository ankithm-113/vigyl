import { useEffect } from 'react';
import { StatusBar } from 'expo-status-bar';
import { StyleSheet, Text, View } from 'react-native';
import * as SplashScreen from 'expo-splash-screen';
import { useFonts, SpaceMono_400Regular, SpaceMono_700Bold } from '@expo-google-fonts/space-mono';

// The screens use fontFamily 'SpaceMono' throughout (guide key decision 3), so the
// family is registered under exactly that name. The font ships inside the app bundle;
// nothing is downloaded at runtime.
void SplashScreen.preventAutoHideAsync();

export default function App() {
  const [fontsLoaded, fontError] = useFonts({
    SpaceMono: SpaceMono_400Regular,
    'SpaceMono-Bold': SpaceMono_700Bold,
  });
  const ready = fontsLoaded || fontError !== null;

  useEffect(() => {
    // A font that fails to load must not leave the app stuck on the splash screen:
    // fall back to the system font rather than hang.
    if (ready) void SplashScreen.hideAsync();
  }, [ready]);

  if (!ready) return null;

  // Day 1 placeholder. Navigation and the four tabs (CMD / AGENTS / HISTORY / SERVERS)
  // arrive with the guide's Day 7.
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
  title: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 18, letterSpacing: 4 },
  subtitle: { color: '#444', fontFamily: 'SpaceMono', fontSize: 11, marginTop: 8 },
});
