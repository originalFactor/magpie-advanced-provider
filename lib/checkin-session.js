import { join } from "node:path";
import { providerStateDir } from "./provider-config.js";
import { hash, SessionLocks, SessionStore } from "./session-store.js";

// Separate from inference auth and conversation records. Configured seed changes
// select a new record; rotated tokens never overwrite the user's configuration.
export async function withCheckinSession(config, ctx, fn) {
  const initial = { accessToken: "", refreshToken: ctx.credential.trim() };
  if (!initial.refreshToken) return fn(ctx, initial);
  const directory = join(providerStateDir(config), "checkin");
  const store = new SessionStore(directory), locks = new SessionLocks(directory);
  const namespace = hash(JSON.stringify([ctx.id, ctx.baseURL, config.checkin.preset]));
  const id = hash(JSON.stringify(initial));
  await store.start();
  return locks.run(namespace, ctx.signal, async () => {
    const saved = await store.get(namespace, "panel-auth", id);
    if (saved && (typeof saved.accessToken !== "string" || !saved.accessToken.trim()
      || typeof saved.refreshToken !== "string" || !saved.refreshToken.trim())) throw new Error("Invalid checkin session");
    const session = { ...(saved ?? initial) };
    ctx.secrets.push(session.accessToken, session.refreshToken);
    session.save = async (tokens) => {
      ctx.secrets.push(tokens.accessToken, tokens.refreshToken);
      // Complete the atomic write even if the deadline fired while a rotating
      // refresh response was arriving; never perform panel actions before save.
      await store.put(namespace, "panel-auth", id, tokens);
      Object.assign(session, tokens);
      ctx.signal.throwIfAborted();
    };
    return fn(ctx, session);
  });
}
