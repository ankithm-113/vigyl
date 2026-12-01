import { useEffect } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import Animated, {
  cancelAnimation, useAnimatedStyle, useSharedValue, withRepeat, withSequence, withTiming,
} from 'react-native-reanimated';

export interface AgentCardProps {
  name: string;
  description: string;
  state: string;
  stateLabel: string;
  isActive: boolean;
  connected: boolean;
}

export function AgentCard({ name, description, stateLabel, isActive, connected }: AgentCardProps) {
  const pulse = useSharedValue(1);
  const active = connected && isActive;

  useEffect(() => {
    if (active) {
      pulse.value = withRepeat(
        withSequence(withTiming(0.4, { duration: 600 }), withTiming(1, { duration: 600 })),
        -1,
        true,
      );
    } else {
      pulse.value = 1;
    }
    return () => cancelAnimation(pulse);
  }, [active, pulse]);

  const indicatorStyle = useAnimatedStyle(() => ({ opacity: pulse.value }));

  return (
    <View
      style={[styles.card, active && styles.cardActive]}
      accessible
      accessibilityLabel={name + ': ' + (connected ? stateLabel : 'not connected')}
    >
      <View style={styles.cardHeader}>
        <Animated.View
          testID="agent-indicator"
          style={[styles.indicator, active && styles.indicatorActive, indicatorStyle]}
        />
        <Text style={styles.agentName}>{name}</Text>
      </View>
      <Text style={styles.agentDescription}>{description}</Text>
      <Text style={[styles.agentState, active && styles.agentStateActive]}>
        {connected ? stateLabel : 'Not connected'}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#0a0a0a',
    borderRadius: 12,
    padding: 16,
    borderWidth: 1,
    borderColor: '#1a1a1a',
  },
  cardActive: { borderColor: '#2a2a2a', backgroundColor: '#0d0d0d' },
  cardHeader: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 6 },
  indicator: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#2a2a2a' },
  indicatorActive: { backgroundColor: '#fff' },
  agentName: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 12, letterSpacing: 2 },
  agentDescription: { color: '#444', fontFamily: 'SpaceMono', fontSize: 10, marginBottom: 8, marginLeft: 18 },
  agentState: { color: '#333', fontFamily: 'SpaceMono', fontSize: 11, marginLeft: 18 },
  agentStateActive: { color: '#888' },
});
