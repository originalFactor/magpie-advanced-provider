import { createHash } from "node:crypto";
import { accountHeaders, protocolOf, providerBaseURLs, providerCredentials } from "./provider-config.js";

function moveToEnd(queue, value) {
  const index = queue.indexOf(value);
  if (index >= 0) queue.push(...queue.splice(index, 1));
}

// One router per provider, shared by discovery, inference and internal requests.
// Queue mutations are synchronous; each request snapshots candidates so concurrent
// failures cannot make it retry a pair or skip an untried candidate.
export function createUpstreamFallback(config, id) {
  const bases = providerBaseURLs(config), keys = providerCredentials(config, id), protocol = protocolOf(config);
  const scope = createHash("sha256").update(JSON.stringify([id, protocol, bases, keys])).digest("hex");
  const multiple = bases.length > 1 || keys.length > 1, base = new URL(bases[0]);
  return {
    scope,
    identityScope: multiple ? scope : undefined,
    redact(text) { return keys.reduce((result, key) => result.split(key).join("[REDACTED]"), text); },
    async fetch(url, init, fetchImpl = fetch) {
      const source = new URL(url);
      if (source.origin !== base.origin || !source.pathname.startsWith(base.pathname)) throw new Error("Request must target the configured upstream");
      const route = source.pathname.slice(base.pathname.length);
      let lastError;
      const keyCandidates = [...keys];
      for (const key of keyCandidates) {
        const baseCandidates = [...bases];
        for (const address of baseCandidates) {
          init.signal?.throwIfAborted();
          const target = new URL(address);
          target.pathname += route; target.search = source.search;
          let response;
          try {
            response = await fetchImpl(target, { ...init, headers: accountHeaders(init.headers, key, protocol) });
          } catch (error) {
            init.signal?.throwIfAborted();
            moveToEnd(bases, address);
            lastError = error;
            continue;
          }
          if (init.signal?.aborted) {
            void response.body?.cancel().catch(() => {});
            init.signal.throwIfAborted();
          }
          if (response.ok) return response;
          moveToEnd(bases, address);
          // Preserve the final HTTP error body; discard earlier bodies without
          // reading or waiting for cancellation of a possibly unbounded stream.
          if (key === keyCandidates.at(-1) && address === baseCandidates.at(-1)) {
            moveToEnd(keys, key);
            return response;
          }
          void response.body?.cancel().catch(() => {});
        }
        moveToEnd(keys, key);
      }
      throw lastError;
    },
  };
}
