import type { CheckinContext, CheckinSession, CheckinTokens } from "./types.ts";
import type { JsonObject } from "../types.ts";
import { isObject, parseTokenBody, sub2ApiReply, tokenExpiry, tokenPair, type PanelReply } from "./panel-common.ts";

export type JsonValue = JsonObject | JsonObject[];

export interface Sub2ApiOptions {
  /** Panel base URL; relative paths resolve against it. */
  panel: URL;
  /** Prefix prepended to relative paths (e.g. "api/v1/"). */
  prefix?: string;
  /** Refresh endpoint URL or path relative to `panel`; default `<panel>/auth/refresh`. */
  refreshUrl?: URL | string;
  /** Persist the access-token expiry derived from the exchange (expires_in / expiresAt / JWT exp). */
  expires?: boolean;
  /** Headers sent with every request, including the refresh exchange. */
  headers?: Record<string, string>;
  /** Send `x-user-ui-request: 1` on authenticated requests (never on refresh). */
  userUI?: boolean;
  /**
   * Substitutes the default `POST { refresh_token }` exchange. Receives the
   * current refresh token and returns the rotated pair, or undefined on
   * refusal. The session persists the pair before any request uses it.
   */
  exchange?: (ctx: CheckinContext, refreshToken: string) => Promise<CheckinTokens | undefined>;
  /** Returns true when a saved access token can be used without refreshing. */
  valid?: (tokens: CheckinTokens) => boolean;
}

export interface Sub2ApiSession {
  /** Account refresh token, or undefined when the configured cred is empty. */
  readonly refreshToken: string | undefined;
  /**
   * Refreshes when the saved access token fails the session's `valid` check.
   * Returns the usable pair, or undefined when the credential can't be used.
   */
  ensure(): Promise<CheckinTokens | undefined>;
  /** Performs one refresh; the returned pair is already persisted in the session. */
  refresh(): Promise<CheckinTokens | undefined>;
  /** True once this invocation performed its single refresh, successful or not. */
  readonly refreshed: boolean;
}

export interface Sub2ApiCallSession extends Sub2ApiSession {
  /** Access token currently held (empty after a failed refresh). */
  readonly accessToken: string;
  /**
   * Authenticated request. With `options.retry !== false`, a completed 401
   * refreshes once and replays the same request once. Transport errors never
   * trigger a refresh or replay.
   */
  call(path: string, method?: string, body?: JsonValue, options?: { retry?: boolean; headers?: Record<string, string> }): Promise<PanelReply>;
}

/** Explicit authenticated request: no implicit refresh or retry. */
export async function panelRequest(ctx: CheckinContext, url: URL, method: string, token: string,
  body?: JsonValue, headers?: Record<string, string>, userUI = false): Promise<PanelReply> {
  ctx.signal.throwIfAborted();
  const outgoing = new Headers({ accept: "application/json", ...headers });
  if (token) {
    outgoing.set("authorization", `Bearer ${token}`);
    if (userUI) outgoing.set("x-user-ui-request", "1");
  }
  if (body !== undefined) outgoing.set("content-type", "application/json");
  const response = await ctx.fetch(url, { method, redirect: "error", headers: outgoing,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let parsed: unknown;
  try { parsed = await response.json(); } catch { /* Never expose raw upstream bodies. */ }
  return sub2ApiReply(parsed, response.status, response.ok);
}

/** Raw Sub2API refresh call. Returns the normalized token pair or undefined when refused/malformed. */
export async function exchangeSub2ApiTokens(ctx: CheckinContext, options: Sub2ApiOptions,
  refreshToken: string, rotate = false): Promise<CheckinTokens | undefined> {
  ctx.signal.throwIfAborted();
  const headers = new Headers({ accept: "application/json", "content-type": "application/json", ...options.headers });
  if (options.userUI) headers.set("x-user-ui-request", "1");
  const response = await ctx.fetch(new URL(options.refreshUrl ?? "auth/refresh", options.panel), { method: "POST", redirect: "error", headers,
    body: JSON.stringify({ refresh_token: refreshToken }) });
  let parsed: unknown;
  try { parsed = await response.json(); } catch { return undefined; }
  const reply = sub2ApiReply(parsed, response.status, response.ok);
  const body = parseTokenBody(reply.ok ? reply.data : parsed);
  if (!reply.ok || !body) return undefined;
  const pair = tokenPair(body, refreshToken, rotate);
  if (!pair) return undefined;
  if (!options.expires) return pair;
  const accessExpiresAt = tokenExpiry(body, pair.accessToken);
  return accessExpiresAt === undefined ? pair : { ...pair, accessExpiresAt };
}

function sessionState(ctx: CheckinContext, session: CheckinSession, options: Sub2ApiOptions) {
  const exchange = options.exchange ?? ((context: CheckinContext, token: string) => exchangeSub2ApiTokens(context, options, token));
  let tokens: CheckinTokens = { accessToken: session.accessToken, refreshToken: session.refreshToken,
    ...(session.accessExpiresAt === undefined ? {} : { accessExpiresAt: session.accessExpiresAt }) };
  let refreshed = false;
  const refresh = async (): Promise<CheckinTokens | undefined> => {
    refreshed = true;
    if (!tokens.refreshToken) return undefined;
    const current = tokens;
    const next = await exchange(ctx, current.refreshToken);
    if (!next) return undefined;
    // Persist rotation before any request uses the new pair.
    await session.save!(next);
    tokens = { ...current, ...next };
    return tokens;
  };
  const ensure = async (): Promise<CheckinTokens | undefined> => {
    if (!tokens.accessToken || tokens.refreshToken && options.valid && !options.valid(tokens)) {
      if (!await refresh()) return undefined;
    }
    return tokens;
  };
  return { get tokens() { return tokens; }, get refreshed() { return refreshed; }, ensure, refresh };
}

/** Sub2API session for presets that own their request and retry policy. */
export function openSub2ApiSession(ctx: CheckinContext, session: CheckinSession, options: Sub2ApiOptions): Sub2ApiSession {
  const state = sessionState(ctx, session, options);
  return {
    get refreshToken() { return state.tokens.refreshToken || undefined; },
    get refreshed() { return state.refreshed; },
    ensure: state.ensure,
    refresh: state.refresh,
  };
}

/**
 * Full Sub2API panel session: `ensure()` refreshes a missing/expired saved
 * session, and `call()` applies the shared 401 refresh-and-retry-once policy.
 */
export function connectSub2ApiSession(ctx: CheckinContext, session: CheckinSession, options: Sub2ApiOptions): Sub2ApiCallSession {
  const state = sessionState(ctx, session, options);
  const prefix = options.prefix ?? "";
  const baseHeaders = { ...options.headers };
  const request = (path: string, method: string, body: JsonValue | undefined, headers?: Record<string, string>) =>
    panelRequest(ctx, new URL(`${prefix}${path}`, options.panel), method, state.tokens.accessToken, body, { ...baseHeaders, ...headers }, options.userUI);
  return {
    get accessToken() { return state.tokens.accessToken; },
    get refreshToken() { return state.tokens.refreshToken || undefined; },
    get refreshed() { return state.refreshed; },
    ensure: state.ensure,
    refresh: state.refresh,
    call: async (path, method = "GET", body, callOptions) => {
      let result = await request(path, method, body, callOptions?.headers);
      if (callOptions?.retry !== false && result.status === 401 && !state.refreshed && await state.refresh()) {
        result = await request(path, method, body, callOptions?.headers);
      }
      return result;
    },
  };
}

export { isObject };
