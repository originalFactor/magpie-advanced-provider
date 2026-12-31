import { createHash } from "node:crypto";
import { accountHeaders, protocolOf, providerBaseURLs, providerCredentials, retrySettings, type ProviderConfig } from "./provider-config.ts";
import { proxySecrets } from "./provider-proxy.ts";

export class CapabilityUnavailableError extends Error {
  readonly code = "capability_unsupported";
}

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

export type RequestOutcome = "completed" | "failed";
// `outcome: "failed"` marks a request whose body revealed a terminal error
// (mid-response SSE error, JSON error envelope, or failed status) after 2xx.
export type UpstreamAttribution = (key: string, outcome?: RequestOutcome) => void;

export interface UpstreamFallback {
  scope: string;
  affinityEnabled: boolean;
  identityScope?: string;
  redact(text: string): string;
  fetch(url: string | URL, init: UpstreamInit, fetchImpl?: UpstreamFetch, affinity?: Affinity, attribution?: UpstreamAttribution): Promise<Response>;
}

function moveToEnd(queue: string[], value: string) {
  const index = queue.indexOf(value);
  if (index >= 0) queue.push(...queue.splice(index, 1));
}

function retryableStatus(status: number) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function retryAfterDelay(value: string | null) {
  if (!value) return undefined;
  const text = value.trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isFinite(seconds) ? seconds * 1000 : undefined;
  }
  const timestamp = Date.parse(text);
  return Number.isNaN(timestamp) ? undefined : Math.max(0, timestamp - Date.now());
}

function waitDelay(ms: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// One router per provider, shared by discovery, inference and internal requests.
// Queue mutations are synchronous; each request snapshots candidates so concurrent
// failures cannot make it retry a pair or skip an untried candidate.
export function createUpstreamFallback(config: ProviderConfig, id: string): UpstreamFallback {
  const bases = providerBaseURLs(config), keys = providerCredentials(config, id), protocol = protocolOf(config);
  const scope = createHash("sha256").update(JSON.stringify([id, protocol, bases, keys])).digest("hex");
  const multiple = bases.length > 1 || keys.length > 1, base = new URL(bases[0]);
  const keyIds = new Map(keys.map((key) => [key, createHash("sha256").update(JSON.stringify([scope, key])).digest("hex")]));
  const source = config.key ?? config.apiKey;
  const pool = Array.isArray(source) || (!!source && typeof source === "object" && Object.hasOwn(source, "keys"));
  const retry = retrySettings(config, pool);
  const secrets = [...keys, ...proxySecrets(config.proxy)].sort((a, b) => b.length - a.length);
  return {
    scope,
    affinityEnabled: keys.length > 1,
    identityScope: multiple ? scope : undefined,
    redact(text: string) { return secrets.reduce((result, key) => result.split(key).join("[REDACTED]"), text); },
    async fetch(url: string | URL, init: UpstreamInit, fetchImpl: UpstreamFetch = fetch, affinity?: Affinity, attribution?: UpstreamAttribution) {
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
      const maxKeyAttempts = pool && retry.switchKeyRetries !== undefined
        ? Math.min(keyCandidates.length, retry.switchKeyRetries + 1)
        : keyCandidates.length;
      let retryNumber = 0;
      const waitRetry = async (retryAfter?: number) => {
        retryNumber++;
        const exponential = retry.initialDelayMs === 0 ? 0
          : retry.initialDelayMs * 2 ** Math.min(retryNumber - 1, 31);
        const delay = retryAfter === undefined ? exponential : retryAfter;
        await waitDelay(Math.min(retry.maxDelayMs, delay), init.signal ?? undefined);
      };
      for (let keyIndex = 0; keyIndex < maxKeyAttempts; keyIndex++) {
        const key = keyCandidates[keyIndex];
        const candidate = { scope, key: keyIds.get(key)! };
        const keyChanged = preferred ? key !== preferred : key !== keyCandidates[0];
        const prepared = affinity?.prepare?.(init, candidate, keyChanged);
        const outgoing = prepared?.init ?? init;
        let inPlaceRetries = 0;
        while (true) {
          const baseCandidates = [...bases];
          let failedResponse: Response | undefined;
          for (let addressIndex = 0; addressIndex < baseCandidates.length; addressIndex++) {
            const address = baseCandidates[addressIndex];
            init.signal?.throwIfAborted();
            const target = new URL(address);
            target.pathname += route; target.search = source.search;
            let response: Response;
            try {
              attribution?.(key);
              response = await fetchImpl(target, { ...outgoing, headers: accountHeaders(outgoing.headers, key, protocol) });
            } catch (error) {
              init.signal?.throwIfAborted();
              // A cached skip goes straight to the next compaction strategy without rotating URLs or keys.
              if (error instanceof CapabilityUnavailableError) throw error;
              moveToEnd(bases, address);
              lastError = error;
              failedResponse = undefined;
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
            failedResponse = response;
            // Preserve the final HTTP error body; discard earlier bodies without
            // reading or waiting for cancellation of a possibly unbounded stream.
            if (addressIndex < baseCandidates.length - 1) void response.body?.cancel().catch(() => {});
          }
          const retryable = failedResponse ? retryableStatus(failedResponse.status) : true;
          const retryAfter = failedResponse && retryable ? retryAfterDelay(failedResponse.headers.get("retry-after")) : undefined;
          if (retryable && inPlaceRetries < retry.retries) {
            if (failedResponse) void failedResponse.body?.cancel().catch(() => {});
            inPlaceRetries++;
            await waitRetry(retryAfter);
            continue;
          }
          moveToEnd(keys, key);
          if (keyIndex + 1 >= maxKeyAttempts) {
            if (failedResponse) return failedResponse;
            throw lastError;
          }
          if (failedResponse) void failedResponse.body?.cancel().catch(() => {});
          if (retryable) await waitRetry(retryAfter);
          break;
        }
      }
      throw lastError;
    },
  };
}
