import { jest } from '@jest/globals';

// Reanimated's bundled mock loads the native Worklets module under jest-expo.
// Keep the component tests on the JS boundary; native timing needs a device.
jest.mock('react-native-reanimated', () => {
  const React = require('react') as typeof import('react');
  const { View } = require('react-native') as typeof import('react-native');
  return {
    __esModule: true,
    default: { View },
    useSharedValue: (value: number) => React.useRef({ value }).current,
    useAnimatedStyle: (updater: () => object) => updater(),
    withTiming: jest.fn((value: number) => value),
    withSequence: jest.fn((...values: number[]) => values[values.length - 1]),
    withRepeat: jest.fn((value: number) => value),
    cancelAnimation: jest.fn(),
  };
});

// Stack routing is exercised in Jest; native pan gestures are not.
jest.mock('react-native-gesture-handler', () => {
  const { View } = require('react-native') as typeof import('react-native');
  return {
    GestureHandlerRootView: View,
    PanGestureHandler: View,
    State: { UNDETERMINED: 0, FAILED: 1, BEGAN: 2, CANCELLED: 3, ACTIVE: 4, END: 5 },
  };
});

// The photo picker is native; tests pass their own pick function.
jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn(async () => ({ canceled: true, assets: null })),
}));

// UI integration tests exercise the JS gate; a device prompt is not available in Jest.
jest.mock('expo-local-authentication', () => ({
  getEnrolledLevelAsync: async () => 1,
  authenticateAsync: async () => ({ success: true }),
}));
