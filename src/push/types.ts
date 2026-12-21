export type Network = "testnet" | "mainnet";
export type PushStatus = "ok" | "error";
export type PushError = "DeviceNotRegistered" | "InvalidCredentials" | string;

export interface ExpoPushMessage {
  to: string;
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
  sound?: "default" | null;
  badge?: number;
  channelId?: string;
  priority?: "default" | "high";
  ttl?: number;
}

export interface ExpoPushTicket {
  status: PushStatus;
  id?: string;
  message?: string;
  details?: {
    error?: PushError;
  };
}


