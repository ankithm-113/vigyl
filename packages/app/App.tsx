import './src/stores/bindings';
import { useEffect, useState } from 'react';
import { StatusBar } from 'expo-status-bar';
import { StyleSheet } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider, initialWindowMetrics } from 'react-native-safe-area-context';
import * as SplashScreen from 'expo-splash-screen';
import { useFonts, SpaceMono_400Regular, SpaceMono_700Bold } from '@expo-google-fonts/space-mono';
import { Navigation } from './src/navigation';
import { useWebSocket } from './src/hooks/useWebSocket';
import { useWorkspaceStore } from './src/stores/workspaceStore';
import { notifier } from './src/lib/expoNotifications';
import { useDeviceSurfaces } from './src/hooks/useDeviceSurfaces';
import { useSettingsStore } from './src/stores/settingsStore';
import { useMobileFeatures } from './src/hooks/useMobileFeatures';

// The screens use fontFamily 'SpaceMono' throughout (guide key decision 3), so the
// family is registered under exactly that name. The font ships inside the app bundle;
// nothing is downloaded at runtime.
// A rejected splash call (no native splash, already hidden) must never surface
// as an unhandled rejection at startup.
SplashScreen.preventAutoHideAsync().catch(() => undefined);

/**
 * How long startup waits for the fonts. A load that neither finishes nor fails
 * would otherwise keep the splash screen up forever; past this the app renders
 * with the system font, and SpaceMono applies if it arrives later.
 */
export const FONT_TIMEOUT_MS = 3000;

export default function App() {
  const [fontsLoaded, fontError] = useFonts({
    SpaceMono: SpaceMono_400Regular,
    'SpaceMono-Bold': SpaceMono_700Bold,
  });
  const [fontTimedOut, setFontTimedOut] = useState(false);
  const ready = fontsLoaded || fontError !== null || fontTimedOut;

  // The one connection for the whole app. Called before the font gate so the
  // hook order never changes between renders.
  const actions = useWebSocket();
  // Part 2: the offline queue, shortcuts and incident polling.
  const mobile = useMobileFeatures(actions);
  // Month 14: widget data, the status notification and notification actions.
  useDeviceSurfaces({ ...actions, runCheck: mobile.runCheck });

  useEffect(() => {
    // Saved servers come from secure storage; the controller connects to the
    // active one as soon as they arrive.
    void useWorkspaceStore.getState().load();
    void useSettingsStore.getState().load();
    // Handler and local permission only; nothing registers for remote push.
    void notifier.init();
  }, []);

  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(() => setFontTimedOut(true), FONT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [ready]);

  useEffect(() => {
    // A font that fails, or hangs past the deadline, must not leave the app stuck
    // on the splash screen: fall back to the system font rather than hang.
    if (ready) SplashScreen.hideAsync().catch(() => undefined);
  }, [ready]);

  if (!ready) return null;

  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
        <Navigation actions={actions} team={actions.team} billing={actions.billing} />
        <StatusBar style="light" />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#000' },
});
