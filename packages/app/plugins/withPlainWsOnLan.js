/**
 * Expo config plugin: let the release APK open plain ws:// connections.
 *
 * Found in the first real APK test (2026-12-25): release builds of Android
 * apps block cleartext traffic to anything but the phone itself, so the app
 * reached the daemon on the LAN only in Expo Go (which allows it) and the
 * standalone APK sat on "Reconnecting" forever. Android's network security
 * config cannot allow a private IP range, only named hosts, so the app-wide
 * flag is the only way to reach a daemon at a LAN address.
 *
 * The app's own guard still applies: it creates no client for a non-loopback
 * host until the user agrees to plain ws:// for that server
 * (connectionController, needsPlaintextConfirmation), and the relay path is
 * always wss://.
 *
 * Runs at prebuild time (EAS), in Node, with expo's own config-plugins.
 */
function withPlainWsOnLan(config) {
  const { withAndroidManifest } = require('expo/config-plugins');
  return withAndroidManifest(config, (mod) => {
    const application = mod.modResults.manifest.application && mod.modResults.manifest.application[0];
    if (!application) throw new Error('withPlainWsOnLan: no <application> in AndroidManifest.xml');
    application.$ = application.$ || {};
    application.$['android:usesCleartextTraffic'] = 'true';
    return mod;
  });
}

module.exports = withPlainWsOnLan;
