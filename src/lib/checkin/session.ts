import { join } from "node:path";
import { providerStateDir, type CheckinConfig, type ProviderConfig } from "../provider-config.ts";
import { hash, SessionLocks, SessionStore } from "../session-store.ts";
import type { CheckinContext, CheckinSession, CheckinTokens, PanelCheckin, RefreshCredential } from "./types.ts";

// Separate from inference auth and conversation records. Configured seed changes select a new record.
export interface CheckinSessionIdentity {
  config: ProviderConfig;
  providerId: string;
  baseURL: string;
  preset: string;
  credential: string;
}

function sessionId(credential: string) {
  return hash(JSON.stringify({ accessToken: "", refreshToken: credential.trim() }));
}

export async function readCheckinSession({ config, providerId, baseURL, preset, credential }: CheckinSessionIdentity): Promise<CheckinTokens | null> {
  if (!credential.trim()) return null;
  const directory = join(providerStateDir(config, providerId), "checkin");
  const store = new SessionStore(directory);
  const namespace = hash(JSON.stringify([providerId, baseURL.replace(/\/$/, ""), preset]));
  return readTokens(store, namespace, sessionId(credential));
}

async function readTokens(store: SessionStore, namespace: string, id: string): Promise<CheckinTokens | null> {
  const saved = await store.get<unknown>(namespace, "panel-auth", id);
  if (saved === null) return null;
  if (!saved || typeof saved !== "object" || typeof (saved as CheckinTokens).accessToken !== "string"
    || !(saved as CheckinTokens).accessToken.trim() || typeof (saved as CheckinTokens).refreshToken !== "string"
    || !(saved as CheckinTokens).refreshToken.trim()
    || ((saved as CheckinTokens).accessExpiresAt !== undefined && !Number.isFinite((saved as CheckinTokens).accessExpiresAt))) {
    throw new Error("Invalid checkin session");
  }
  const { accessToken, refreshToken, accessExpiresAt } = saved as CheckinTokens;
  return { accessToken, refreshToken, ...(accessExpiresAt === undefined ? {} : { accessExpiresAt }) };
}

export async function withCheckinSession(config: ProviderConfig, ctx: CheckinContext, secrets: string[], fn: PanelCheckin,
  refreshCredential?: RefreshCredential) {
  const initial = { accessToken: "", refreshToken: ctx.credential.trim() };
  if (!initial.refreshToken) return fn(ctx, initial);
  const directory = join(providerStateDir(config), "checkin");
  const store = new SessionStore(directory), locks = new SessionLocks(directory);
  const { preset } = config.checkin as Extract<CheckinConfig, { type: "preset" }>;
  const namespace = hash(JSON.stringify([ctx.id, ctx.baseURL, preset]));
  let id = sessionId(ctx.credential);
  await store.start();
  return locks.run(namespace, ctx.signal, async () => {
    const saved = await readTokens(store, namespace, id);
    const session: CheckinSession = { ...(saved ?? initial) };
    secrets.push(session.accessToken, session.refreshToken);
    const writeCredential = async (tokens: CheckinTokens) => {
      if (!ctx.saveCredential || !refreshCredential) return;
      const credential = refreshCredential(ctx.credential, tokens.refreshToken);
      if (credential === ctx.credential) return;
      const nextId = sessionId(credential);
      if (nextId !== id) await store.put(namespace, "panel-auth", nextId, tokens);
      await ctx.saveCredential(credential);
      id = nextId;
    };
    // Legacy sessions can already hold a valid access token and never refresh during this run.
    if (saved) await writeCredential(saved);
    session.save = async (tokens) => {
      secrets.push(tokens.accessToken, tokens.refreshToken);
      // Complete the atomic write even if the deadline fired while a rotating
      // refresh response was arriving; never perform panel actions before save.
      await store.put(namespace, "panel-auth", id, tokens);
      Object.assign(session, tokens);
      ctx.signal.throwIfAborted();
      await writeCredential(tokens);
    };
    return fn(ctx, session);
  });
}
