# Building the Vigyl app

## Which build to use

Start with **preview on Android** if you just want to install Vigyl on your
phone. It runs by itself, without a development server or a store account.

| Profile | Android | iOS | Use it for |
|---|---|---|---|
| `development` | APK | Device build (IPA) | Live development with Metro |
| `preview` | APK | Device build (IPA) | Internal testing without Metro |
| `production` | AAB | Release IPA | Play Store and TestFlight |

## What costs money

- **Free:** the EAS CLI, an Expo account, EAS Build within the free plan's
  build allowance, Expo Go, and installing Android APKs directly. No Google
  Play account is needed for the APKs.
- **Paid:** additional EAS Build capacity if you exceed the free allowance;
  Apple Developer Program membership (annual fee) for the EAS iPhone device
  builds and TestFlight; Google Play Console registration (one-time fee) for
  Play Store testing or publishing.

If you do not have a paid Apple membership, use Expo Go for iPhone testing
instead. Everything in Expo Go can be tested except Face ID; the native Face ID
prompt needs a custom build. You do not need to buy a store account to start
testing the app on Android.

## Setup (once)

Run `npm install` at the repository root first if you have not since pulling,
then open PowerShell at the repository root:

```powershell
npm install -g eas-cli
cd packages/app
eas login
eas init
```

Sign in with your free Expo account. `eas init` links the app to your EAS
project and writes `expo.extra.eas.projectId` into `app.json`. Review the diff
and commit the project ID yourself once it points to the correct project. Keep
the existing app identifiers and version. Never commit signing credentials,
service-account files, or personal account information.

All the commands below run from `packages/app`. EAS builds run in the cloud
and upload the repository as git sees it: anything in `.gitignore` (`.env`,
`.vigyl/`, `PROGRESS.md`, `build_docs/`) stays on your laptop. **Do not add an
`.easignore` file**: it replaces `.gitignore` for uploads, and anything it
forgets would be sent. Let EAS manage signing credentials when prompted unless
you already have signing set up.

## Register your iPhone (before an internal iOS build)

Skip this step on Android. You need a paid Apple Developer account.

```powershell
eas device:create
```

Follow the registration link on the iPhone to register it, then include that
device when EAS creates the provisioning profile for the build. Repeat for
any additional test device and build again so it is included.

## Development build

```powershell
eas build --platform android --profile development
eas build --platform ios --profile development
```

Run only the command for the platform you need. When EAS finishes, open the
build link on the phone:

- **Android:** download the APK, tap it, and allow installs from that browser
  or file manager when Android asks. Tap Install, then turn the permission
  off again.
- **iPhone:** open the internal distribution link on the registered device
  in Safari and tap Install. Enable Developer Mode if iOS asks for it.

To run the development client, start Metro on your laptop:

```powershell
npx expo start --dev-client
```

Open Vigyl on the phone and connect to Metro on the same Wi-Fi network using
the QR code displayed by Metro.

## Preview build (the easiest Android phone test)

```powershell
eas build --platform android --profile preview
eas build --platform ios --profile preview
```

These are standalone internal builds. On Android, open the EAS link on the
phone and install the APK exactly as above. On a registered iPhone, use the
internal installation link in Safari. No Metro server is needed: open Vigyl.

The profiles share the same app identifiers, so they are not separate apps
that can sit side by side on the phone. `APP_VARIANT` labels each build; it
does not change those identifiers.

## Production build (when you are ready for the stores)

```powershell
eas build --platform android --profile production
eas build --platform ios --profile production
```

- **Android:** download the `.aab` from EAS. It cannot be installed directly
  like an APK. Upload the bundle to the Play Console internal testing track,
  add testers, and use the track's opt-in link to install from Google Play.
- **iOS:** the Release IPA is for App Store Connect, not sideloading. Run
  `eas submit --platform ios --latest` to upload the latest iOS build and
  distribute it to testers through TestFlight in App Store Connect.
  They install TestFlight from the App Store, accept the invitation, and
  install Vigyl there.

Production builds increment the native build number remotely; the marketing
version stays `0.3.0`. Submission is a separate step, not automatic. Supply
any account or signing information at submission time, not in `eas.json`.

## No Apple Developer account? Use Expo Go

Install Expo Go from the phone's store. From `packages/app`:

```powershell
npx expo start --go
```

Connect the phone and laptop to the same Wi-Fi, scan the QR code, and open the
app. This is free and needs no EAS build. Face ID on iOS cannot be tested in
Expo Go; use an actual development or preview device build for that check.
