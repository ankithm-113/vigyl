import { Platform } from 'react-native';
import type { StatusSnapshot } from '../lib/deviceStatus';

/**
 * Binds the widget to react-native-android-widget, lazily.
 *
 * The native module exists only in the EAS build. In Expo Go (or on iOS),
 * requiring the library throws at import, so every entry point here is
 * guarded: the widget is simply absent there, and the app still starts.
 */

type WidgetLib = typeof import('react-native-android-widget');

function load(): WidgetLib | null {
  if (Platform.OS !== 'android') return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('react-native-android-widget') as WidgetLib;
  } catch {
    return null;
  }
}

/** From index.ts, before the app registers: the headless task must exist from cold start. */
export function registerWidget(): boolean {
  const lib = load();
  if (!lib) return false;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createWidgetTaskHandler } = require('./widgetTaskHandler') as typeof import('./widgetTaskHandler');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { readWidgetSnapshot } = require('../lib/deviceStatus') as typeof import('../lib/deviceStatus');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { secureStore } = require('../lib/secureStore') as typeof import('../lib/secureStore');
    lib.registerWidgetTaskHandler(createWidgetTaskHandler(() => readWidgetSnapshot(secureStore)));
    return true;
  } catch {
    return false;
  }
}

/** Redraw every placed Vigyl widget now, from the app. */
export async function renderWidgets(snapshot: StatusSnapshot | null): Promise<void> {
  const lib = load();
  if (!lib) return;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { VigylStatusWidget, WIDGET_NAME } = require('./VigylStatusWidget') as typeof import('./VigylStatusWidget');
  try {
    await lib.requestWidgetUpdate({
      widgetName: WIDGET_NAME,
      renderWidget: () => <VigylStatusWidget snapshot={snapshot} />,
    });
  } catch {
    // no widget placed, or the launcher refused: nothing to draw
  }
}
