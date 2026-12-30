import type { FetchImpl, Protocol } from "../types.ts";

export interface PresetMetadata {
  id: string;
  name: string;
  description: string;
  order: number;
  default?: boolean;
  telegram?: boolean;
  baseURLs?: string[];
  credential: {
    mode: "token" | "login";
    scope?: "key" | "account";
    validateLogin?: boolean;
    label: string;
    placeholder?: string;
    hint?: string;
  };
  ui: { hint: string };
}

export interface CheckinContext {
  id: string;
  baseURL: string;
  baseURLs: string[];
  protocol: Protocol;
  key: string;
  keys: string[];
  credential: string;
  saveCredential?: (credential: string) => Promise<void>;
  refreshToken: string;
  headers: Headers;
  provider: unknown;
  signal: AbortSignal;
  fetch: FetchImpl;
  queryBalance(): Promise<number>;
  telegram?: TelegramActions;
}

export interface TelegramMessage {
  id: number;
  text: string;
  out: boolean;
  buttons: string[][];
}

export type TelegramPeer = string | { username: string; botId: string };

export interface TelegramActions {
  sendMessage(peer: TelegramPeer, text: string): Promise<TelegramMessage>;
  getMessages(peer: string, limit?: number): Promise<TelegramMessage[]>;
  waitForReply(peer: TelegramPeer, afterId: number): Promise<TelegramMessage>;
  clickButton(peer: string, messageId: number, text: string): Promise<string>;
}

export interface CheckinResult {
  outcome: "claimed" | "done" | "ineligible" | "inactive" | "captcha" | "failed";
  message?: string;
  credit?: number;
  streak?: number;
  until?: string;
}

export interface CheckinTokens {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt?: number;
}

export interface CheckinSession extends CheckinTokens {
  // Only a session seeded with a nonempty refresh token has a backing store.
  save?: (tokens: CheckinTokens) => Promise<void>;
}

export type PanelCheckin = (ctx: CheckinContext, session: CheckinSession) => Promise<CheckinResult>;
export type RefreshCredential = (credential: string, refreshToken: string) => string;
