export interface Channel {
  start(onMessage: (sender: string, text: string, reply: (msg: string) => Promise<void>) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
}
