# Voice agent (Android app)

Hands-free status for when your hands are busy: ask "what is the status?" and
hear the answer. Two-way turns use the same on-device speech recognition as
voice commands ([VOICE.md](VOICE.md)), and the app reads the answer aloud.

Off by default. Turn it on under **SERVERS > SETTINGS > Voice agent (read
aloud)**. It lives on the inbox screen (**AGENTS > INBOX**).

## The rules

- **Reading is instant.** Five things can be asked for by voice, and each
  sends one fixed read-only request:

  | Say | Sends |
  |---|---|
  | "what is the status", "is production healthy" | `/health` |
  | "any alerts", "read the alerts" | `/alerts` |
  | "read my inbox", "what needs me" | `/inbox` |
  | "metrics" | `/metrics` |
  | "who is on call" | `/oncall` |

  The answer is read aloud. Code, and long values such as keys or hashes,
  are left out of what is spoken.
- **Anything else becomes a card.** "Restart nginx" shows a **VOICE
  REQUEST** card. It is sent only after you tap **SEND** and pass the
  fingerprint, face or passcode prompt. Then it takes the normal path: the
  command policy, the approval gate and, if it needs one, the usual approval
  card with its own biometric check.
- **Voice never approves** (board X-14). Saying "approve", "yes", "go
  ahead", "deny" or "reject" only gets a spoken "I can not approve or deny by
  voice". Nothing is sent and nothing is proposed. The voice panel is given
  two things it can do, read and send. It has no approve or deny at all.
- **No raw audio leaves the phone.** Recognition is on the device only. No
  audio is saved. Only text is sent, and only as above.

## How it is held

- `packages/app/src/lib/voiceAgent.ts`: `routeTranscript` checks for decision
  words first, then the closed read list, and otherwise makes a proposal.
  `VoiceAgentDeps` has `read`, `propose`, `speak` and `enabled`, and nothing
  else.
- `packages/app/src/components/VoiceAgentPanel.tsx`: its props are `readOnly`
  and `send`. `send` runs only after the biometric gate.
- `packages/app/src/lib/connectionController.ts` `readOnly()` refuses any
  command that is not in `READ_COMMANDS`.
- `packages/app/src/lib/tts.ts`: expo-speech, loaded lazily (no install
  script). In Expo Go, nothing is spoken.
- Tests: `voiceAgent.test.ts` checks the structure (no voice file calls
  approve or deny, or reaches the connection, the approval card or the focus
  store) and the behaviour (every decision phrase is refused). Also
  `InboxScreen.test.tsx`.

## Testing it on the APK

1. **SERVERS > SETTINGS**: turn on **Voice agent (read aloud)**.
2. **AGENTS > INBOX**: the voice agent panel is at the top.
3. Hold **MIC** and say "what is the status". The answer is spoken within a
   second or two, and nothing appears in the command history.
4. Ask for something that needs approval (say "clean up the build folder"
   from CMD) and leave it waiting. On INBOX, hold MIC and say "approve". You
   hear the refusal, and the approval is still waiting.
5. Say "restart nginx". A card appears. Tap **SEND**, then cancel the
   fingerprint prompt: nothing is sent. Tap **SEND** again and confirm: the
   request is sent.
6. Turn the setting off. The panel disappears.
