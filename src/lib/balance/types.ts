import type { TransportFetch } from "../session-request.ts";

export interface BalanceMetadata {
  id: string;
  name: string;
  order: number;
  default?: boolean;
  fallbackToApiKey: boolean;
  summary: string;
  hint: string;
  baseURLs?: string[];
}

export interface BalanceContext {
  id: string;
  baseURL: string;
  key: string;
  userId?: string;
  headers: Headers;
  signal: AbortSignal;
  fetch(path: string | URL, init?: RequestInit): Promise<Response>;
}

export interface PresetContext extends BalanceContext {
  fetchImpl?: TransportFetch;
  useWafer: boolean;
  options: RequestInit & { protocol?: string; tls?: { rejectUnauthorized: boolean } };
}

export interface BalancePreset {
  run(ctx: PresetContext): Promise<number>;
}
