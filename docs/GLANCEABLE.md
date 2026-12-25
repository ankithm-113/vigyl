# Glanceable surfaces: watch and car

The point is to know in two seconds whether something needs you. A glance
surface shows **one status line and one safe action**. Nothing on a watch or
in a car can change anything.

Turn it on under **SERVERS > SETTINGS > Glance mode (watch and car)**. It
needs the **Status notification** on as well
([ANDROID-WIDGETS-WEAR.md](ANDROID-WIDGETS-WEAR.md)).

## What it shows

The status notification becomes a glance:

- **One line**: health, a deploy if one is running, and how many items in
  the agent inbox wait on you: "Up · 2 need you", "Up · all clear",
  "Unreachable". At most 40 characters. No command text, no output, no alert
  text, no approval details.
- **One action**: **Refresh**. It only asks the server for its alerts again
  and redraws the line. It does not bring the phone app forward.

Android bridges the notification to a paired Wear OS watch by itself.

## What can never happen from a glance

- No Approve, Deny, Send, Run or Health button. The glance category has
  exactly one action.
- Any tap on a glance notification is read by the router as Refresh, or
  opening the app on the phone, or nothing. A forged action identifier, or
  data carrying an approval id, does nothing. See `parseResponse` in
  `notificationActions.ts`.
- The approval notification is unchanged. On a watch, **Approve on phone**
  still only opens the app and starts the biometric prompt.

## Android Auto

expo-notifications (SDK 58) has no option for `MessagingStyle` or
`CarExtender`, which is what Android Auto needs to show a notification as a
car card. So Vigyl does not claim Android Auto support. The glance
notification's content is car-safe (one line, one read-only action), and if
the system bridges it, that is all a car sees. Real Android Auto support needs
a native module that builds a `CarAppService` or a `MessagingStyle`
notification. That is a follow-up with its own review. Its rule stays the
same: nothing that changes state.

## The widget

The home-screen widget already has one line of status and one action (a tap
opens the app; nothing else is clickable). It does not show the inbox count.
Its stored record is checked field by field, and adding a field to it needs
its own review.

## Where it lives

- `packages/app/src/lib/glance.ts`: the line, the category, the one action.
- `packages/app/src/lib/deviceStatus.ts`: `createStatusNotifier({ glance })`.
- `packages/app/src/lib/notificationActions.ts`: the glance category and
  parsing.
- Tests: `glance.test.ts`.
