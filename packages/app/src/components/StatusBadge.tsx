import { useEffect } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import Animated, {
  cancelAnimation, useAnimatedStyle, useSharedValue, withRepeat, withSequence, withTiming,
} from 'react-native-reanimated';
import type { ConnectionStatus } from '../stores/connectionStore';

const STATES: Record<ConnectionStatus, { label: string; color: string; accessibilityLabel: string }> = {
  connected: { label: 'LIVE', color: '#4eff91', accessibilityLabel: 'Connected' },
  connecting: { label: 'CONNECTING', color: '#ffd24e', accessibilityLabel: 'Connecting' },
  reconnecting: { label: 'RECONNECTING', color: '#ffd24e', accessibilityLabel: 'Reconnecting' },
  unauthorized: { label: 'UNAUTHORIZED', color: '#ff4e4e', accessibilityLabel: 'Unauthorized' },
  idle: { label: 'OFFLINE', color: '#444', accessibilityLabel: 'Offline' },
};

export function StatusBadge({ status }: { status: ConnectionStatus }) {
  const opacity = useSharedValue(1);
  const connected = status === 'connected';

  useEffect(() => {
    if (connected) {
      opacity.value = withRepeat(
        withSequence(withTiming(0.3, { duration: 1200 }), withTiming(1, { duration: 1200 })),
        -1,
      );
    } else {
      opacity.value = 1;
    }
    return () => {
      cancelAnimation(opacity);
    };
  }, [connected, opacity]);

  const dotStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));
  const state = STATES[status];

  return (
    <View
      style={styles.container}
      accessible
      accessibilityRole="text"
      accessibilityLabel={state.accessibilityLabel}
      accessibilityLiveRegion="polite"
    >
      <Animated.View style={[styles.dot, { backgroundColor: state.color }, dotStyle]} />
      <Text style={[styles.text, { color: state.color }]}>{state.label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  text: { fontFamily: 'SpaceMono', fontSize: 10, letterSpacing: 1 },
});
