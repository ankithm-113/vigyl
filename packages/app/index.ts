import { registerRootComponent } from 'expo';

import App from './App';
import { registerWidget } from './src/widget/register';

// Month 14: the home-screen widget's headless task. A no-op outside an
// Android build that includes the widget module (Expo Go, iOS).
registerWidget();

// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
// It also ensures that whether you load the app in Expo Go or in a native build,
// the environment is set up appropriately
registerRootComponent(App);
