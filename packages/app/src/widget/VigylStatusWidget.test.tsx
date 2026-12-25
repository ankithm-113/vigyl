import { render, screen } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { deriveStatus, type StatusSnapshot } from '../lib/deviceStatus';
import { IDLE_AGENTS } from '../stores/connectionStore';
import { VigylStatusWidget, WIDGET_NAME } from './VigylStatusWidget';
import { createWidgetTaskHandler } from './widgetTaskHandler';

// The widget library draws through a native module that only exists in the
// APK. Here its two primitives become plain views, so the tree can be read.
jest.mock('react-native-android-widget', () => {
  const { Text, View } = require('react-native') as typeof import('react-native');
  return {
    FlexWidget: ({ children, clickAction, accessibilityLabel }: { children?: ReactNode; clickAction?: string; accessibilityLabel?: string }) =>
      <View testID={'flex:' + (clickAction ?? 'none')} accessibilityLabel={accessibilityLabel}>{children}</View>,
    TextWidget: ({ text }: { text: string }) => <Text>{text}</Text>,
  };
});

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);

function snapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    ...deriveStatus({
      workspaceName: 'Office server', status: 'connected', agentState: { ...IDLE_AGENTS },
      commands: [], alerts: [], now: NOW, lastSeen: null,
    }),
    ...overrides,
  };
}

test('shows the server, its health and the last check; the whole widget only opens the app', async () => {
  await render(<VigylStatusWidget snapshot={snapshot()} />);
  expect(screen.getByText('Office server')).toBeTruthy();
  expect(screen.getByText('Up')).toBeTruthy();
  expect(screen.getByText(/^Up · checked [0-9]{2}:[0-9]{2}$/)).toBeTruthy();
  expect(screen.getAllByTestId(/^flex:/).map(node => node.props.testID)).toEqual(['flex:OPEN_APP']);
});

test('a deploy in progress, and an unreachable server', async () => {
  const deploying = await render(<VigylStatusWidget snapshot={snapshot({ busy: true, deploy: { active: true, since: NOW - 60_000 } })} />);
  expect(screen.getByText('Deploying')).toBeTruthy();
  expect(screen.getByText(/^Deploy in progress since/)).toBeTruthy();
  await deploying.unmount();
  await render(<VigylStatusWidget snapshot={snapshot({ health: 'unreachable', lastCheck: NOW - 120_000 })} />);
  expect(screen.getByText('Unreachable')).toBeTruthy();
});

test('widget data off: nothing about the server', async () => {
  await render(<VigylStatusWidget snapshot={null} />);
  expect(screen.getByText('Widget data is off')).toBeTruthy();
  expect(screen.queryByText('Office server')).toBeNull();
});

test('the headless task draws the stored snapshot and ignores clicks and other widgets', async () => {
  const read = jest.fn(async () => snapshot());
  const handler = createWidgetTaskHandler(read);
  const renderWidget = jest.fn();
  const info = { widgetName: WIDGET_NAME, widgetId: 1, width: 200, height: 100,
    screenInfo: { screenHeightDp: 800, screenWidthDp: 400, density: 2, densityDpi: 320, fontScale: 1 } };

  for (const widgetAction of ['WIDGET_ADDED', 'WIDGET_UPDATE', 'WIDGET_RESIZED'] as const) {
    await handler({ widgetInfo: info, widgetAction, renderWidget });
  }
  expect(renderWidget).toHaveBeenCalledTimes(3);
  expect(read).toHaveBeenCalledTimes(3);

  await handler({ widgetInfo: info, widgetAction: 'WIDGET_CLICK', renderWidget });
  await handler({ widgetInfo: info, widgetAction: 'WIDGET_DELETED', renderWidget });
  await handler({ widgetInfo: { ...info, widgetName: 'Other' }, widgetAction: 'WIDGET_UPDATE', renderWidget });
  expect(renderWidget).toHaveBeenCalledTimes(3);
  expect(read).toHaveBeenCalledTimes(3);
});

test('a failed read draws the off state instead of failing', async () => {
  const handler = createWidgetTaskHandler(async () => { throw new Error('store unavailable'); });
  const renderWidget = jest.fn();
  await handler({
    widgetInfo: { widgetName: WIDGET_NAME, widgetId: 1, width: 1, height: 1,
      screenInfo: { screenHeightDp: 1, screenWidthDp: 1, density: 1, densityDpi: 1, fontScale: 1 } },
    widgetAction: 'WIDGET_UPDATE',
    renderWidget,
  });
  expect(renderWidget).toHaveBeenCalledTimes(1);
  const element = renderWidget.mock.calls[0]![0] as { props: { snapshot: unknown } };
  expect(element.props.snapshot).toBeNull();
});

test('part 3: the inbox count is drawn when the record has it, and not otherwise', async () => {
  const counted = await render(<VigylStatusWidget snapshot={snapshot({ inbox: 3 })} />);
  expect(screen.getByText('3 waiting in inbox')).toBeTruthy();
  await counted.unmount();
  await render(<VigylStatusWidget snapshot={snapshot()} />);
  expect(screen.queryByText(/waiting in inbox|Inbox clear/)).toBeNull();
  expect(screen.getByText('Up')).toBeTruthy();
});
