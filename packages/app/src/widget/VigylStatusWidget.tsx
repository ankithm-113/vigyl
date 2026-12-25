import { FlexWidget, TextWidget } from 'react-native-android-widget';
import { HEALTH_LABEL, inboxLine, statusLine, type Health, type StatusSnapshot } from '../lib/deviceStatus';

/** The name in app.json's react-native-android-widget plugin entry. */
export const WIDGET_NAME = 'VigylStatus';

const HEALTH_COLOR: Record<Health, `#${string}`> = {
  up: '#4eff91',
  degraded: '#ffd24e',
  unreachable: '#ff4e4e',
  none: '#888888',
};

/**
 * The home-screen widget (Month 14 feature 38). Read-only: the whole widget
 * opens the app, and nothing else is clickable, so no action can run from it.
 * It draws only the stored snapshot (lib/deviceStatus.ts), never a secret.
 */
export function VigylStatusWidget({ snapshot }: { snapshot: StatusSnapshot | null }) {
  const off = snapshot === null;
  const health = snapshot?.health ?? 'none';
  const headline = off ? 'Widget data is off' : snapshot.deploy.active ? 'Deploying' : HEALTH_LABEL[health];
  const color = off ? HEALTH_COLOR.none : snapshot.deploy.active ? '#ffd24e' : HEALTH_COLOR[health];
  // Part 3 (167): only a count the record carries; an older record has none.
  const inbox = off ? null : inboxLine(snapshot);
  return (
    <FlexWidget
      clickAction="OPEN_APP"
      accessibilityLabel={'Vigyl: ' + headline + '. Opens the app.'}
      style={{
        height: 'match_parent',
        width: 'match_parent',
        backgroundColor: '#000000',
        borderRadius: 16,
        padding: 12,
        flexDirection: 'column',
        justifyContent: 'space-between',
      }}
    >
      <TextWidget text="VIGYL" style={{ fontSize: 11, color: '#888888', letterSpacing: 0.2 }} />
      <TextWidget
        text={off ? 'Turn it on in Vigyl settings' : snapshot.server ?? 'No server selected'}
        maxLines={1}
        truncate="END"
        style={{ fontSize: 13, color: '#ffffff' }}
      />
      <TextWidget text={headline} style={{ fontSize: 18, color, fontWeight: 'bold' }} />
      {inbox !== null && (
        <TextWidget text={inbox} maxLines={1} truncate="END" style={{ fontSize: 11, color: '#ffd24e' }} />
      )}
      <TextWidget
        text={off ? 'Opens Vigyl' : statusLine(snapshot)}
        maxLines={1}
        truncate="END"
        style={{ fontSize: 11, color: '#aaaaaa' }}
      />
    </FlexWidget>
  );
}
