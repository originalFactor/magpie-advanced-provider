import { RefreshCache } from "./refresh-cache.ts";
import type { ModelMap, ProviderConfig } from "./provider-config.ts";
import type { RequestHistoryStore } from "./request-history.ts";
import type { FetchImpl } from "./types.ts";

export const CATALOG_URL = "https://pi.dev/api/models";
export const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const NATIVE_PROVIDERS = ["openai", "anthropic", "google", "deepseek", "xai", "mistral", "moonshotai", "minimax", "zai"];

interface CatalogModel {
  type?: string;
  name?: string;
  baseUrl?: string;
  reasoning?: boolean;
  input?: string[];
  thinkingLevelMap?: Record<string, string | null>;
  compat?: { supportsTemperature?: boolean };
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  contextWindow?: number;
  maxTokens?: number;
}

type Catalog = Record<string, Record<string, CatalogModel>>;

const MAX_CACHE_ENTRIES = 4;

function parseCatalog(value: unknown): Catalog {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid catalog");
  return value as Catalog;
}

export function createCatalogCache(ttlMs: number, store?: RequestHistoryStore, stop?: AbortSignal,
  fetcher: FetchImpl = (...args) => fetch(...args)) {
  return new RefreshCache<Catalog>(ttlMs, async () => {
    const timeout = AbortSignal.timeout(4000);
    const response = await fetcher(CATALOG_URL, { redirect: "error", signal: stop ? AbortSignal.any([stop, timeout]) : timeout });
    if (!response.ok) throw new Error("catalog unavailable");
    return parseCatalog(await response.json());
  }, { store, identity: "pi-catalog-v1", decode: parseCatalog, stop, fallback: {} });
}

// Share the public catalog across provider slots, including concurrent startup.
export function createCatalogLoader(fetcher: FetchImpl = (...args) => fetch(...args)) {
  const cache = new Map<number, RefreshCache<Catalog>>();
  function entry(ttlMs: number) {
    let item = cache.get(ttlMs);
    cache.delete(ttlMs);
    item ??= createCatalogCache(ttlMs, undefined, undefined, fetcher);
    cache.set(ttlMs, item);
    if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
    return item;
  }
  return Object.assign((ttlMs = 86400000) => entry(ttlMs).read(), { entry });
}

export const loadModelCatalog = createCatalogLoader();

function host(url: string | undefined) {
  if (url === undefined) return;
  try { return new URL(url).host; } catch { return undefined; }
}

function catalogModel(models: Record<string, CatalogModel>, id: string) {
  if (!models || typeof models !== "object" || !Object.hasOwn(models, id)) return;
  const model = models[id];
  if (!model || typeof model !== "object" || Array.isArray(model) || (model.type && model.type !== "chat")) return;
  if (model.input !== undefined && (!Array.isArray(model.input) || model.input.some((kind) => typeof kind !== "string"))) return;
  return model;
}

function findModel(catalog: Catalog, id: string, config: ProviderConfig) {
  const baseHosts = (Array.isArray(config.baseURL) ? config.baseURL : [config.baseURL]).map(host).filter(Boolean);
  const slash = id.indexOf("/");
  const namespace = slash < 0 ? "" : id.slice(0, slash);
  if (Object.hasOwn(catalog, namespace)) {
    const entry = catalogModel(catalog[namespace], id.slice(slash + 1));
    if (entry) return entry;
  }
  const candidates = [];
  for (const [provider, models] of Object.entries(catalog)) {
    const model = catalogModel(models, id);
    if (!model) continue;
    const native = NATIVE_PROVIDERS.indexOf(provider);
    const score = baseHosts.includes(host(model.baseUrl)) ? -3 : provider === config.id ? -2
      : native >= 0 ? native : NATIVE_PROVIDERS.length;
    candidates.push({ model, provider, score });
  }
  candidates.sort((a, b) => a.score - b.score || a.provider.localeCompare(b.provider));
  return candidates[0]?.model;
}

export function enrichModels(models: ModelMap, config: ProviderConfig, catalog: Catalog): ModelMap {
  return Object.fromEntries(Object.entries(models).map(([id, model]) => {
    const source = findModel(catalog, id, config);
    if (!source) return [id, model];
    const variants = source.reasoning ? Object.fromEntries(LEVELS.filter((level) => {
      const mapped = source.thinkingLevelMap?.[level];
      return mapped !== null && (!["xhigh", "max"].includes(level) || mapped !== undefined);
    }).map((level) => [level, {}])) : {};
    return [id, { ...model, name: source.name ?? id, reasoning: source.reasoning === true,
      temperature: source.compat?.supportsTemperature ?? true,
      attachment: (source.input ?? []).some((kind) => kind !== "text"),
      modalities: { input: source.input ?? ["text"], output: model.modalities?.output ?? ["text"] },
      cost: { input: source.cost?.input ?? 0, output: source.cost?.output ?? 0,
        cache: { read: source.cost?.cacheRead ?? 0, write: source.cost?.cacheWrite ?? 0 } },
      limit: { context: source.contextWindow ?? 0, output: source.maxTokens ?? 0 }, variants }];
  }));
}
