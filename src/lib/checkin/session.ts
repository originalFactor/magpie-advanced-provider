import { join } from "node:path";
import { providerStateDir, type CheckinConfig, type ProviderConfig } from "../provider-config.js";
import { hash, SessionLocks, SessionStore } from "../session-store.js";
import type { CheckinContext, CheckinSession, CheckinTokens, PanelCheckin } from "./types.js";

// Separate from inference auth and conversation records. Configured seed changes
// select a new record; rotated tokens never overwrite the user's configuration.
export async function withCheckinSession(config: ProviderConfig, ctx: CheckinContext, secrets: string[], fn: PanelCheckin) {
  const initial = { accessToken: "", refreshToken: ctx.credential.trim() };
  if (!initial.refreshToken) return fn(ctx, initial);
  const directory = join(providerStateDir(config), "checkin");
  const store = new SessionStore(directory), locks = new SessionLocks(directory);
  const { preset } = config.checkin as Extract<CheckinConfig, { type: "preset" }>;
  const namespace = hash(JSON.stringify([ctx.id, ctx.baseURL, preset]));
  const id = hash(JSON.stringify(initial));
  await store.start();
  return locks.run(namespace, ctx.signal, async () => {
    const saved = await store.get(namespace, "panel-auth", id) as CheckinTokens | null;
    if (saved && (typeof saved.accessToken !== "string" || !saved.accessToken.trim()
      || typeof saved.refreshToken !== "string" || !saved.refreshToken.trim())) throw new Error("Invalid checkin session");
    const session: CheckinSession = { ...(saved ?? initial) };
    secrets.push(session.accessToken, session.refreshToken);
    session.save = async (tokens) => {
      secrets.push(tokens.accessToken, tokens.refreshToken);
      // Complete the atomic write even if the deadline fired while a rotating
      // refresh response was arriving; never perform panel actions before save.
      await store.put(namespace, "panel-auth", id, tokens);
      Object.assign(session, tokens);
      ctx.signal.throwIfAborted();
    };
    return fn(ctx, session);
  });
}
