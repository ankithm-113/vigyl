/**
 * Part 3, feature 161: the hands-free voice agent, the logic without React
 * or native modules (tested under node:test).
 *
 * Two-way turns over the push-to-talk recognizer (lib/voice.ts, on-device
 * only, no audio kept or sent) and text-to-speech (lib/tts.ts):
 *
 *   - **Reading is instant.** A transcript that matches the closed list of
 *     read requests below (status, alerts, inbox, metrics, on call) is sent
 *     as that fixed read-only command, and the reply is read aloud.
 *   - **Anything else becomes a card.** The words are shown as a voice
 *     request that is sent only after a tap and the biometric prompt
 *     (VoiceAgentPanel). It then takes the ordinary path: policy, approval
 *     gate, HITL card with its own biometric check.
 *   - **Voice can never approve** (board X-14). This module has no approve
 *     dependency at all: VoiceAgentDeps offers read, propose and speak, and
 *     nothing else. Saying "approve", "yes", "deny" or "go ahead" is answered
 *     with a spoken refusal and nothing is sent or proposed. The structural
 *     test checks that no voice file reaches an approve path.
 *   - **Off by default** (settings.voiceAgent).
 */

export type ReadRequest = 'status' | 'alerts' | 'inbox' | 'metrics' | 'oncall';

/** The only commands a voice turn sends by itself. All read-only on the daemon. */
export const READ_COMMANDS: Readonly<Record<ReadRequest, string>> = Object.freeze({
  status: '/health',
  alerts: '/alerts',
  inbox: '/inbox',
  metrics: '/metrics',
  oncall: '/oncall',
});

const READ_PATTERNS: ReadonlyArray<readonly [ReadRequest, RegExp]> = [
  ['inbox', new RegExp('^(what|anything)( (needs|need|is waiting|waits))?( on)? (me|my attention)|^(read|check|open)( me)?( my| the)? inbox$|^inbox$', 'i')],
  ['alerts', new RegExp('^((read|any|show|what are)( me)?( the)? )?(recent |new )?alerts$', 'i')],
  ['metrics', new RegExp('^((read|show)( me)?( the)? )?metrics$', 'i')],
  ['oncall', new RegExp('^(who is|whos|who.s) on ?call$', 'i')],
  ['status', new RegExp('^((what is|whats|what.s|how is|hows|how.s)( the)? (status|health|server|production|prod)( doing)?|(is )?(production|prod|the server) (healthy|ok|up)|status|health)$', 'i')],
];

/**
 * Words that answer an approval. Never acted on: a decision needs a tap and
 * the biometric prompt on the approval card.
 */
const DECISION = new RegExp('(^|[^a-z])(approve|approved|approving|approval|authori[sz]e|confirm|accept|allow|deny|denied|reject|decline)([^a-z]|$)|^(yes|yeah|yep|ok|okay|sure|go ahead|do it|go for it|ship it)([^a-z].*)?$', 'i');

export const DECISION_REPLY = 'I can not approve or deny by voice. Open the approval and tap it; it asks for your fingerprint.';
export const MAX_SPOKEN_CHARS = 280;

export type VoiceTurn =
  | { kind: 'read'; request: ReadRequest; command: string }
  | { kind: 'refuse_decision'; reply: string }
  | { kind: 'propose'; text: string }
  | { kind: 'ignored' };

function printable(raw: string): string {
  let out = '';
  for (const char of raw) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 32 || (code >= 127 && code < 160) ? ' ' : char;
  }
  return out.replace(new RegExp(' +', 'g'), ' ').trim();
}

/** A transcript, printable, without the punctuation the recognizer adds at the end. */
function normalise(raw: string): string {
  return printable(raw).replace(new RegExp('[?!.,]+$'), '').trim();
}

/** What a transcript turns into. Decisions are checked first, so "approve status" is still refused. */
export function routeTranscript(raw: string): VoiceTurn {
  const text = normalise(typeof raw === 'string' ? raw : '').slice(0, 500);
  if (text === '') return { kind: 'ignored' };
  if (DECISION.test(text)) return { kind: 'refuse_decision', reply: DECISION_REPLY };
  for (const [request, pattern] of READ_PATTERNS) {
    if (pattern.test(text)) return { kind: 'read', request, command: READ_COMMANDS[request] };
  }
  return { kind: 'propose', text };
}

/**
 * Text fit to be spoken: printable, no code fences or long token-like runs
 * (a key or hash read aloud helps nobody and could be overheard), capped.
 */
export function speakableText(raw: string, max: number = MAX_SPOKEN_CHARS): string {
  const fence = String.fromCharCode(96).repeat(3);
  let text = typeof raw === 'string' ? raw.split(fence).filter((_, i) => i % 2 === 0).join(' ') : '';
  text = printable(text.split(String.fromCharCode(96)).join(''));
  text = text
    .split(' ')
    .map(word => (word.length > 32 && new RegExp('^[A-Za-z0-9_+/=:-]+$').test(word) ? '(a long value)' : word))
    .join(' ');
  return text.length > max ? text.slice(0, max - 3).trimEnd() + '...' : text;
}

/** What the agent may do. There is deliberately no approve or deny here. */
export interface VoiceAgentDeps {
  enabled(): boolean;
  /** Send one of READ_COMMANDS and resolve with the reply text, or null when it failed. */
  read(command: string): Promise<string | null>;
  /** Show the words as a voice request card (sent only after a tap and the biometric prompt). */
  propose(text: string): void;
  speak(text: string): void;
}

export function createVoiceAgent(deps: VoiceAgentDeps) {
  return {
    async turn(transcript: string): Promise<VoiceTurn> {
      if (!deps.enabled()) return { kind: 'ignored' };
      const turn = routeTranscript(transcript);
      switch (turn.kind) {
        case 'refuse_decision':
          deps.speak(turn.reply);
          break;
        case 'read': {
          const command = READ_COMMANDS[turn.request];
          let reply: string | null = null;
          try {
            reply = await deps.read(command);
          } catch {
            reply = null;
          }
          deps.speak(reply === null ? 'The server did not answer.' : speakableText(reply));
          break;
        }
        case 'propose':
          deps.propose(turn.text);
          deps.speak('Tap the card to send that. It needs your fingerprint.');
          break;
        case 'ignored':
          break;
      }
      return turn;
    },
    /** Read an alert or a result aloud, when the agent is on. */
    announce(text: string): void {
      if (!deps.enabled()) return;
      const spoken = speakableText(text);
      if (spoken !== '') deps.speak(spoken);
    },
  };
}

export type VoiceAgent = ReturnType<typeof createVoiceAgent>;
