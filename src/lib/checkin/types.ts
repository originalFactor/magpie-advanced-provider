import type { FetchImpl, Protocol } from "../types.js";

export interface PresetMetadata {
  id: string;
  name: string;
  description: string;
  order: number;
  default?: boolean;
  credential: { mode: "token" | "login"; label: string; placeholder?: string; hint?: string };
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
  refreshToken: string;
  headers: Headers;
  provider: unknown;
  signal: AbortSignal;
  fetch: FetchImpl;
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
