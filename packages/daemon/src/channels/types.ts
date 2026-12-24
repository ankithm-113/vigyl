/**
 * The Channel adapter interface (Month 14, expansion guide Phase D).
 *
 * A channel is a chat surface (Slack, Discord, Teams, later Telegram and
 * WhatsApp) that turns messages into commands and shows results. It decides
 * who may talk to the daemon and renders what comes back. It never decides
 * whether something runs: commands go through daemon.handleCommand, and every
 * approval decision goes through daemon.approve()/deny() with the person who
 * pressed the button as the owner (ApprovalDecider in policy.ts). The
 * daemon's ApprovalStore checks that owner again, with expiry and single use.
 *
 * capabilities.biometric says whether the surface proves a person with a
 * biometric check before an approval (the Vigyl app does; chat apps do not).
 * Channels without it may approve only `write`-risk requests: see policy.ts.
 */
import type { ApprovalRequiredResult, CommandResult, DaemonStatus, HandleOptions } from '../daemon';
import type { ProgressReporter } from '../self-heal';

/** How much harm an approved request can do. `read` never reaches approval. */
export type ApprovalRisk = 'write' | 'destructive';

export interface ChannelCapabilities {
  /** Interactive buttons on a message (Approve / Deny). */
  buttons: boolean;
  /** Replies can be threaded under the request. */
  threads: boolean;
  /** The surface proves a person with a biometric check before approving. */
  biometric: boolean;
}

/**
 * Where a reply goes. conversationId and userId are the channel's own ids;
 * `context` is opaque to everyone but the channel that made it (Discord's
 * interaction token, Teams' service URL and activity id).
 */
export interface Target {
  conversationId: string;
  userId: string;
  context?: unknown;
}

/** A command a channel received from an allow-listed person. */
export interface IncomingCommand {
  /** The channel's id ('discord', 'teams', 'slack'). */
  channel: string;
  /** The approval owner key: 'discord:<user id>', 'teams:<aad object id>'. */
  owner: string;
  kind: 'run' | 'status';
  /** The request text, for kind 'run'. */
  text: string;
  target: Target;
}

/** A line of text that is not a command result (status, refusals, notices). */
export interface ChannelNotice {
  status: 'notice';
  text: string;
}

export type Result = CommandResult | ChannelNotice;

/** An approval prompt: the daemon's request plus what this channel may do with it. */
export type ApprovalRequest = ApprovalRequiredResult & {
  risk: ApprovalRisk;
  /** False when this channel may only deny (destructive on a non-biometric channel). */
  chatMayApprove: boolean;
};

export interface Channel {
  readonly id: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  onCommand(cb: (cmd: IncomingCommand) => void): void;
  sendResult(target: Target, result: Result): Promise<void>;
  /**
   * Show an approval prompt to the requester. Resolves true when it was
   * delivered. It does not wait for, or make, the decision: the button press
   * comes back through the channel and goes to ApprovalDecider.
   */
  requestApproval(target: Target, req: ApprovalRequest): Promise<boolean>;
  readonly capabilities: ChannelCapabilities;
}

/**
 * The daemon calls channels make, and no others. VigylDaemon has them; tests
 * pass a fake. approvalRisk reads the pending approval's own subject.
 */
export interface ChannelDaemon {
  handleCommand(text: string, onProgress: ProgressReporter, options?: HandleOptions): Promise<CommandResult>;
  approve(approvalId: string, onProgress: ProgressReporter, options?: HandleOptions): Promise<CommandResult>;
  deny(approvalId: string, options?: HandleOptions): boolean;
  /** The risk of a pending approval, or undefined when it is not pending. */
  approvalRisk(approvalId: string): ApprovalRisk | undefined;
  readonly status?: Pick<DaemonStatus, 'busy' | 'version' | 'pendingApprovals'>;
}
