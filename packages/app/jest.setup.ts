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
