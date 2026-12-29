import { readCheckinSession } from "./checkin/session.ts";
import { providerAccounts, providerBaseURLs, type ProviderConfig } from "./provider-config.ts";
import { configurations, type ProviderOptions } from "./provider-runtime.ts";

type Location = { layer: Record<string, unknown>; field: string };
type Rotation = { providerId: string; value: string };

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function layersFor(options: ProviderOptions, id: string) {
  const provider = object(options.providers?.[id]);
  const templates = options.templates ?? {};
  const referenced = Array.isArray(provider?.templates) ? provider.templates.filter((name): name is string => typeof name === "string") : [];
  return [options.defaultTemplate, ...referenced.map((name) => templates[name]), provider]
    .filter((layer): layer is Record<string, unknown> => !!layer && typeof layer === "object" && !Array.isArray(layer));
}

function effectiveFieldLocation(layers: Record<string, unknown>[], field: string): Location | undefined {
  for (let i = layers.length - 1; i >= 0; i--) {
    if (typeof layers[i][field] === "string") return { layer: layers[i], field };
  }
}

function accountSource(options: ProviderOptions, id: string, keyId: string) {
  const layers = layersFor(options, id);
  let sourceLayer: Record<string, unknown> | undefined;
  let field: "key" | "apiKey" | undefined;
  for (let i = layers.length - 1; i >= 0; i--) {
    if (layers[i].key !== undefined || layers[i].apiKey !== undefined) {
      sourceLayer = layers[i];
      field = layers[i].key !== undefined ? "key" : "apiKey";
      break;
    }
  }
  if (!sourceLayer || !field) return undefined;
  const raw = sourceLayer[field];
  const entries = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  const indexed = keyId.match(/^key-(\d+)$/);
  const index = indexed ? Number(indexed[1]) - 1 : entries.findIndex((entry) => object(entry)?.id === keyId);
  const entry = entries[index];
  const sharedCredential = effectiveFieldLocation(layers, "cred");
  return { layers, sharedCredential, entry: object(entry), rawEntry: entry, index };
}

function credentialLocation(options: ProviderOptions, id: string, keyId: string, member?: number): Location | undefined {
  const source = accountSource(options, id, keyId);
  if (!source) return undefined;
  const { entry, sharedCredential } = source;
  if (entry && Array.isArray(entry.keys)) {
    if (member === undefined && typeof entry.cred === "string") return { layer: entry, field: "cred" };
    if (member !== undefined) {
      const rawMember = entry.keys[member];
      const memberObject = object(rawMember);
      if (memberObject && typeof memberObject.cred === "string") return { layer: memberObject, field: "cred" };
    }
    return sharedCredential;
  }
  if (entry && typeof entry.cred === "string") return { layer: entry, field: "cred" };
  return sharedCredential;
}

function credentialValue(seed: string, refresh: string): string {
  try {
    const value: unknown = JSON.parse(seed);
    const parsed = object(value);
    if (parsed && typeof parsed.new_api_refresh === "string") {
      if (parsed.new_api_refresh.trim().replace(/^new_api_refresh=/i, "").split(";", 1)[0].trim() === refresh) return seed;
      return JSON.stringify({ ...parsed, new_api_refresh: refresh });
    }
  } catch { /* Plain refresh-token credentials are stored as strings. */ }
  return refresh;
}

export async function exportProviderOptions(saved: ProviderOptions): Promise<{ options: ProviderOptions; warnings: string[] }> {
  const options = structuredClone(saved);
  const rotations = new Map<Record<string, unknown>, { field: string; values: Rotation[] }>();
  async function collect(provider: ProviderConfig & { id: string }, baseURL: string, config: ProviderConfig, keyId: string, seed: string, member?: number) {
    const credential = seed.trim();
    if (!credential) return;
    const providerId = provider.id;
    const checkin = provider.checkin;
    if (!checkin || checkin.type !== "preset") return;
    const record = await readCheckinSession({ config, providerId, baseURL, preset: checkin.preset, credential });
    if (!record) return;
    const value = credentialValue(credential, record.refreshToken);
    if (value === credential) return;
    const location = credentialLocation(options, providerId, keyId, member);
    if (!location) return;
    const rotation = rotations.get(location.layer) ?? { field: location.field, values: [] };
    rotation.values.push({ providerId, value });
    rotations.set(location.layer, rotation);
  }

  for (const provider of configurations(saved)) {
    if (provider.enabled === false || !provider.checkin || provider.checkin.type !== "preset") continue;
    const baseURL = providerBaseURLs(provider)[0];
    if (!baseURL) continue;
    const accounts = providerAccounts(provider, provider.id);
    for (const account of accounts) {
      const source = accountSource(saved, provider.id, account.keyId);
      const rawPool = source?.entry && Array.isArray(source.entry.keys) ? source.entry : undefined;
      if (rawPool?.cred && typeof rawPool.cred === "string") {
        await collect(provider, baseURL, { ...account.config, cred: rawPool.cred }, account.keyId, rawPool.cred);
        continue;
      }
      if (Array.isArray(account.config.key)) {
        for (const [slot, binding] of account.config.credentialBindings.entries()) {
          if (typeof binding.cred === "string") await collect(provider, baseURL, account.config, account.keyId, binding.cred, slot);
        }
        continue;
      }
      if (typeof account.config.cred === "string") await collect(provider, baseURL, account.config, account.keyId, account.config.cred);
    }
  }

  const warnings: string[] = [];
  for (const [layer, { field, values }] of rotations) {
    const distinct = new Set(values.map(({ value }) => value));
    if (distinct.size !== 1) {
      warnings.push(`共享签到凭据存在冲突，未导出轮换值：${[...new Set(values.map(({ providerId }) => providerId))].join(", ")}`);
      continue;
    }
    layer[field] = values[0].value;
  }
  return { options, warnings };
}
