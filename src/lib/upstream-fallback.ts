import { createHash } from "node:crypto";
import { accountHeaders, protocolOf, providerBaseURLs, providerCredentials, type ProviderConfig } from "./provider-config.js";

export interface UpstreamInit extends RequestInit {
  protocol?: string;
  tls?: { rejectUnauthorized?: boolean };
}

export type UpstreamFetch = (url: URL, init: UpstreamInit & { headers: Headers }) => Promise<Response>;

export interface AffinityBinding {
  scope: string;
  key: string;
  upstreamSessionId?: string;
}

export interface Affinity {
  binding?: AffinityBinding | null;
  prepare?(init: UpstreamInit, candidate: AffinityBinding, keyChanged: boolean): { init: UpstreamInit; upstreamSessionId?: string };
  onSuccess?(binding: AffinityBinding): unknown;
}

export interface UpstreamFallback {
  scope: string;
  affinityEnabled: boolean;
  identityScope?: string;
  redact(text: string): string;
  fetch(url: string | URL, init: UpstreamInit, fetchImpl?: UpstreamFetch, affinity?: Affinity): Promise<Response>;
}

function moveToEnd(queue: string[], value: string) {
  const index = queue.indexOf(value);
  if (index >= 0) queue.push(...queue.splice(index, 1));
}

// One router per provider, shared by discovery, inference and internal requests.
// Queue mutations are synchronous; each request snapshots candidates so concurrent
// failures cannot make it retry a pair or skip an untried candidate.
export function createUpstreamFallback(config: ProviderConfig, id: string): UpstreamFallback {
  const bases = providerBaseURLs(config), keys = providerCredentials(config, id), protocol = protocolOf(config);
  const scope = createHash("sha256").update(JSON.stringify([id, protocol, bases, keys])).digest("hex");
  const multiple = bases.length > 1 || keys.length > 1, base = new URL(bases[0]);
  const keyIds = new Map(keys.map((key) => [key, createHash("sha256").update(JSON.stringify([scope, key])).digest("hex")]));
  return {
    scope,
    affinityEnabled: keys.length > 1,
    identityScope: multiple ? scope : undefined,
    redact(text: string) { return keys.reduce((result, key) => result.split(key).join("[REDACTED]"), text); },
    async fetch(url: string | URL, init: UpstreamInit, fetchImpl: UpstreamFetch = fetch, affinity?: Affinity) {
      const source = new URL(url);
      if (source.origin !== base.origin || !source.pathname.startsWith(base.pathname)) throw new Error("Request must target the configured upstream");
      const route = source.pathname.slice(base.pathname.length);
      let lastError;
      const keyCandidates = [...keys];
      // Only a previously successful, scope-matched key may override the shared
      // queue. This context is internal, never a fetch option or HTTP header.
      const previous = affinity?.binding;
      const preferred = previous?.scope === scope
        ? keys.find((key) => keyIds.get(key) === previous.key) : undefined;
      if (preferred) keyCandidates.unshift(...keyCandidates.splice(keyCandidates.indexOf(preferred), 1));
      for (const key of keyCandidates) {
        const candidate = { scope, key: keyIds.get(key)! };
        const keyChanged = preferred ? key !== preferred : key !== keyCandidates[0];
        const prepared = affinity?.prepare?.(init, candidate, keyChanged);
        const outgoing = prepared?.init ?? init;
        const baseCandidates = [...bases];
        for (const address of baseCandidates) {
          init.signal?.throwIfAborted();
          const target = new URL(address);
          target.pathname += route; target.search = source.search;
          let response;
          try {
            response = await fetchImpl(target, { ...outgoing, headers: accountHeaders(outgoing.headers, key, protocol) });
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
          if (response.ok) {
            if (affinity && keys.length > 1) {
              const binding = { ...candidate, ...(prepared?.upstreamSessionId ? { upstreamSessionId: prepared.upstreamSessionId } : {}) };
              const changed = affinity.binding?.scope !== scope || affinity.binding?.key !== binding.key
                || affinity.binding?.upstreamSessionId !== binding.upstreamSessionId;
              affinity.binding = binding;
              if (changed) await affinity.onSuccess?.(binding);
            }
            return response;
          }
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
