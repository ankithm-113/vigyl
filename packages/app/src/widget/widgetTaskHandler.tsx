import type { WidgetTaskHandlerProps } from 'react-native-android-widget';
import type { StatusSnapshot } from '../lib/deviceStatus';
import { VigylStatusWidget, WIDGET_NAME } from './VigylStatusWidget';

/**
 * The widget's headless task: Android calls it when the widget is added,
 * resized or due for its periodic update. It draws the stored snapshot and
 * does nothing else. A click is OPEN_APP, which Android handles itself
 * without calling here; any other click is ignored, so no action can ever
 * run from the home screen.
 */
export function createWidgetTaskHandler(read: () => Promise<StatusSnapshot | null>) {
  return async function widgetTaskHandler({ widgetInfo, widgetAction, renderWidget }: Pick<WidgetTaskHandlerProps, 'widgetInfo' | 'widgetAction' | 'renderWidget'>): Promise<void> {
    if (widgetInfo.widgetName !== WIDGET_NAME) return;
    switch (widgetAction) {
      case 'WIDGET_ADDED':
      case 'WIDGET_UPDATE':
      case 'WIDGET_RESIZED': {
        let snapshot: StatusSnapshot | null = null;
        try {
          snapshot = await read();
        } catch {
          snapshot = null;
        }
        renderWidget(<VigylStatusWidget snapshot={snapshot} />);
        return;
      }
      default:
        return;
    }
  };
}
