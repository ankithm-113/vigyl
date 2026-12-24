# Voice commands (Android app)

Hold the **MIC** button on the command screen and say what you want. Your words
appear in the command box. Read them, fix them if needed, then tap send. Voice
is on by default and can be turned off under **SERVERS > SETTINGS > Voice
commands**.

## The rules

- **Speech becomes text on the phone.** Recognition requires Android's
  on-device recognizer (`requiresOnDeviceRecognition`, plus
  `EXTRA_PREFER_OFFLINE`). If the phone has no on-device recognizer, the app
  says "Voice needs on-device speech recognition" and records nothing. It
  never falls back to a network recognizer.
- **No audio is stored or sent.** Audio is never saved to a file
  (`recordingOptions.persist` is false) and never passed to Vigyl's daemon,
  relay or any server. Only the text goes into the command box.
- **Nothing is sent until you tap send.** The transcript only fills the box,
  and you can edit it there. It then takes the normal path: the command
  policy, the approval gate, self-heal and history.
- **Voice never approves.** A destructive command still needs the approval
  sheet and your fingerprint, face or device passcode. While an approval is
  on screen, the mic button is off. Saying "approve" just puts the word in
  the command box. The daemon answers approvals only through the typed
  approve frame, never through text.
- **The microphone is asked for on first use.** The app first says why it
  wants it. **Not now** asks nothing. **Continue** shows Android's permission
  prompt. If you refuse, the app tells you where to turn it back on.

## How to use it

| Action | What happens |
|---|---|
| Hold MIC, speak, release | Listens while held and stops when you let go. The text is in the box. |
| Tap MIC | Listens until you stop speaking. Tap again to stop sooner. |
| Nothing heard | "Did not catch that." The box keeps what was there. |
| Language pack missing | "The offline speech pack for this language is not installed." Add English (US) under Android Settings > System > Languages > Speech (the path differs by phone). |

The language is English (US).

## Where it lives

- `packages/app/src/lib/voice.ts`: the logic (options, permission flow,
  transcript cleaning, error messages), tested without a phone.
- `packages/app/src/lib/expoSpeech.ts`: the binding to
  `expo-speech-recognition`, loaded lazily so Expo Go (which lacks the native
  module) shows "voice unavailable" instead of crashing.
- `packages/app/src/components/VoiceButton.tsx`: the button and the rationale.
- `app.json`: the `expo-speech-recognition` plugin adds `RECORD_AUDIO` and
  lets the app see the on-device recognizer (`com.google.android.as`).

## Testing it on the APK

These need a real Android phone with the EAS build. Expo Go cannot run them.

1. Install the new APK. Open **SERVERS > SETTINGS**. **Voice commands** is on,
   and the other two are off.
2. On **CMD**, connected to a server, tap **MIC**. The "Use the microphone?"
   sheet appears *before* any Android prompt. Tap **Not now**. Android must
   not ask.
3. Tap **MIC** again, then **Continue**. Android asks for the microphone.
   Allow it.
4. Turn on airplane mode. Hold **MIC** and say "show disk usage". Release.
   The box shows the text and **nothing is sent** (no new entry in the list).
   This proves recognition is on the phone.
5. Edit the text, then tap send. Exactly one command runs.
6. Say "clean up the build folder" (or any request your rules hold for
   approval) and send it. The approval sheet appears and the MIC button is
   greyed out. Approve still needs your fingerprint or passcode.
7. Turn voice off in settings. The MIC button disappears.
8. On a phone without on-device recognition (if you have one), MIC shows
   "Voice needs on-device speech recognition" and Android never asks for
   the microphone.
9. Android Settings > Apps > Vigyl > Permissions > Microphone > Don't allow.
   Tap MIC. The app says the microphone is off and how to turn it on.
