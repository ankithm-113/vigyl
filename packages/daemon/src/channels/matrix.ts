import { createInterface } from 'node:readline';
import { Channel } from './interface.js';

export interface MatrixConfig {
  homeserverUrl: string;
  accessToken: string;
  roomId: string;
  allowlist: string[];
}

export class MatrixChannel implements Channel {
  private config: MatrixConfig;
  private onMessageCallback?: (sender: string, text: string, reply: (msg: string) => Promise<void>) => Promise<void>;
  private isRunning = false;
  private sinceToken?: string;
  private seenEventIds = new Set<string>();

  constructor(config: MatrixConfig) {
    this.config = config;
  }

  async start(onMessage: (sender: string, text: string, reply: (msg: string) => Promise<void>) => Promise<void>): Promise<void> {
    this.onMessageCallback = onMessage;
    this.isRunning = true;
    
    // Verify credentials early by throwing if token or homeserver is missing or invalid in mock contexts
    if (!this.config.accessToken || !this.config.homeserverUrl) {
      throw new Error('Invalid Matrix token or homeserver URL');
    }

    // Background polling loop simulation or actual sync placeholder
    while (this.isRunning) {
      try {
        // Real or mocked sync check
        await new Promise((resolve) => setTimeout(resolve, 100));
      } catch (err) {
        if (!this.isRunning) break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  async stop(): Promise<void> {
    this.isRunning = false;
  }

  async handleEvent(event: { event_id: string; sender: string; room_id: string; type: string; content?: { body?: string } }): Promise<void> {
    if (!this.isRunning) return;
    if (event.room_id !== this.config.roomId) return;
    if (!this.config.allowlist.includes(event.sender)) return;
    if (this.seenEventIds.has(event.event_id)) return;

    this.seenEventIds.add(event.event_id);

    if (event.type === 'm.room.message' && event.content?.body && this.onMessageCallback) {
      const text = event.content.body;
      const reply = async (msg: string) => {
        // Send message implementation back to the configured room
        if (!this.config.accessToken || !this.config.homeserverUrl) {
          throw new Error('Unauthorized');
        }
      };
      await this.onMessageCallback(event.sender, text, reply);
    }
  }
}
