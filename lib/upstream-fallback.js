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
  const pools = Object.fromEntries(Object.entries(config.keyPools ?? {}).map(([name, value]) => [name, Array.isArray(value) ? value : [value]]));
  const poolKeys = new Map(Object.entries(pools).map(([name, values]) => [name, values]));
  const modelPools = new Map();
  for (const [model, value] of Object.entries(config.models && !Array.isArray(config.models) ? config.models : {})) {
    const selection = value?.keyPools ?? value?.keyPool;
    if (selection !== undefined) { modelPools.set(model, selection); if (value?.id) modelPools.set(value.id, selection); }
  }
  const scope = createHash("sha256").update(JSON.stringify([id, protocol, bases, keys])).digest("hex");
  const multiple = bases.length > 1 || keys.length > 1, base = new URL(bases[0]);
  const keyIds = new Map(keys.map((key) => [key, createHash("sha256").update(JSON.stringify([scope, key])).digest("hex")]));
  return {
    scope,
    affinityEnabled: keys.length > 1,
    identityScope: multiple ? scope : undefined,
    redact(text) { return keys.reduce((result, key) => result.split(key).join("[REDACTED]"), text); },
    async fetch(url, init, fetchImpl = fetch, affinity) {
      const source = new URL(url);
      if (source.origin !== base.origin || !source.pathname.startsWith(base.pathname)) throw new Error("Request must target the configured upstream");
      const route = source.pathname.slice(base.pathname.length);
      let lastError;
      let eligibleKeys = keys;
      if (poolKeys.size && typeof init.body === "string") {
        try {
          const model = JSON.parse(init.body)?.model;
          const selectedPools = modelPools.get(model);
          if (selectedPools !== undefined) {
            const names = Array.isArray(selectedPools) ? selectedPools : [selectedPools];
            eligibleKeys = [...new Set(names.flatMap((name) => poolKeys.get(name) ?? []))];
            if (!eligibleKeys.length) throw new Error(`模型 ${model} 未配置有效密钥池`);
          }
        } catch (error) { if (error.message?.includes("未配置有效密钥池")) throw error; }
      }
      const keyCandidates = [...eligibleKeys];
      // Only a previously successful, scope-matched key may override the shared
      // queue. This context is internal, never a fetch option or HTTP header.
      const preferred = affinity?.binding?.scope === scope
        ? eligibleKeys.find((key) => keyIds.get(key) === affinity.binding.key) : undefined;
      if (preferred) keyCandidates.unshift(...keyCandidates.splice(keyCandidates.indexOf(preferred), 1));
      for (const key of keyCandidates) {
        const candidate = { scope, key: keyIds.get(key) };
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
