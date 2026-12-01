import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { createNotifier } from './notifications';

export const notifier = createNotifier(Notifications, { platform: Platform.OS });
