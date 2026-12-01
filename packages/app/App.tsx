import './src/stores/bindings';
import { useEffect } from 'react';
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

  // The one connection for the whole app. Called before the font gate so the
  // hook order never changes between renders.
  const actions = useWebSocket();

  useEffect(() => {
    // Saved servers come from secure storage; the controller connects to the
    // active one as soon as they arrive.
    void useWorkspaceStore.getState().load();
    // Handler and local permission only; nothing registers for remote push.
    void notifier.init();
  }, []);

  useEffect(() => {
    // A font that fails to load must not leave the app stuck on the splash screen:
    // fall back to the system font rather than hang.
    if (ready) void SplashScreen.hideAsync();
  }, [ready]);

  if (!ready) return null;

  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
        <Navigation actions={actions} />
        <StatusBar style="light" />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#000' },
});
