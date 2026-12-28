import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { protocolOf } from "./provider-config.ts";
import type { JsonObject, Protocol } from "./types.ts";

export const TAKEOVER_PROVIDER_ID = "advanced-provider";
export const TAKEOVER_SYNTHETIC_KEY_ID = "takeover";

export interface TakeoverModelMetadata extends JsonObject {
  protocol?: Protocol;
  name?: string;
  tool_call?: boolean;
  reasoning?: boolean;
  temperature?: boolean;
  attachment?: boolean;
  modalities?: { input?: string[]; output?: string[] };
  cost?: { input?: number; output?: number; cache?: { read?: number; write?: number } };
  limit?: { context?: number; output?: number };
  options?: JsonObject;
  variants?: Record<string, JsonObject>;
}

export interface TakeoverRoutingConfig {
  enabled: boolean;
  perProvider: boolean;
  provider: { name?: string };
  order: string[];
  metadata: Map<string, TakeoverModelMetadata>;
}

const METADATA_FIELDS = new Set(["protocol", "name", "tool_call", "reasoning", "temperature", "attachment", "modalities", "cost", "limit", "options", "variants"]);

function object(value: unknown, path: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} 必须是对象`);
  return value as JsonObject;
}

function boolean(value: unknown, path: string) {
  if (typeof value !== "boolean") throw new Error(`${path} 必须是布尔值`);
  return value;
}

function nonEmpty(value: unknown, path: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${path} 必须是非空字符串`);
  return value;
}

function nonNegative(value: unknown, path: string) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`${path} 必须是非负数值`);
  return value;
}

function positiveInteger(value: unknown, path: string) {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${path} 必须是正整数`);
  return value as number;
}

function strings(value: unknown, path: string) {
  if (!Array.isArray(value) || !value.length || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`${path} 必须是非空字符串数组`);
  }
  return [...new Set(value.map((item) => (item as string).trim()))];
}

function parseMetadata(value: unknown, alias: string): TakeoverModelMetadata {
  const source = object(value, `global.takeoverRouting.metadata.${alias}`);
  for (const key of Object.keys(source)) {
    if (!METADATA_FIELDS.has(key)) throw new Error(`global.takeoverRouting.metadata.${alias}.${key} 不是支持的声明字段`);
  }
  const result: TakeoverModelMetadata = {};
  if (source.protocol !== undefined) {
    if (typeof source.protocol !== "string") throw new Error(`metadata.${alias}.protocol 必须是 responses、chat 或 anthropic`);
    result.protocol = protocolOf({ protocol: source.protocol });
  }
  if (source.name !== undefined) result.name = nonEmpty(source.name, `metadata.${alias}.name`);
  for (const field of ["tool_call", "reasoning", "temperature", "attachment"] as const) {
    if (source[field] !== undefined) result[field] = boolean(source[field], `metadata.${alias}.${field}`);
  }
  if (source.modalities !== undefined) {
    const modalities = object(source.modalities, `metadata.${alias}.modalities`);
    const normalized: TakeoverModelMetadata["modalities"] = {};
    if (modalities.input !== undefined) normalized.input = strings(modalities.input, `metadata.${alias}.modalities.input`);
    if (modalities.output !== undefined) normalized.output = strings(modalities.output, `metadata.${alias}.modalities.output`);
    result.modalities = normalized;
  }
  if (source.cost !== undefined) {
    const cost = object(source.cost, `metadata.${alias}.cost`);
    const normalized: NonNullable<TakeoverModelMetadata["cost"]> = {};
    if (cost.input !== undefined) normalized.input = nonNegative(cost.input, `metadata.${alias}.cost.input`);
    if (cost.output !== undefined) normalized.output = nonNegative(cost.output, `metadata.${alias}.cost.output`);
    if (cost.cache !== undefined) {
      const cache = object(cost.cache, `metadata.${alias}.cost.cache`);
      normalized.cache = {};
      if (cache.read !== undefined) normalized.cache.read = nonNegative(cache.read, `metadata.${alias}.cost.cache.read`);
      if (cache.write !== undefined) normalized.cache.write = nonNegative(cache.write, `metadata.${alias}.cost.cache.write`);
    }
    result.cost = normalized;
  }
  if (source.limit !== undefined) {
    const limit = object(source.limit, `metadata.${alias}.limit`);
    const normalized: NonNullable<TakeoverModelMetadata["limit"]> = {};
    if (limit.context !== undefined) normalized.context = positiveInteger(limit.context, `metadata.${alias}.limit.context`);
    if (limit.output !== undefined) normalized.output = positiveInteger(limit.output, `metadata.${alias}.limit.output`);
    result.limit = normalized;
  }
  if (source.options !== undefined) result.options = object(source.options, `metadata.${alias}.options`);
  if (source.variants !== undefined) {
    const variants = object(source.variants, `metadata.${alias}.variants`);
    const normalized: Record<string, JsonObject> = {};
    for (const [name, variant] of Object.entries(variants)) normalized[name] = object(variant, `metadata.${alias}.variants.${name}`);
    result.variants = normalized;
  }
  return result;
}

const disabled = (): TakeoverRoutingConfig => ({ enabled: false, perProvider: false, provider: {}, order: [], metadata: new Map() });

export function parseTakeoverRouting(value: unknown): TakeoverRoutingConfig {
  if (value === undefined) return disabled();
  const source = object(value, "global.takeoverRouting");
  for (const key of Object.keys(source)) {
    if (!["enabled", "perProvider", "provider", "order", "metadata"].includes(key)) throw new Error(`global.takeoverRouting.${key} 不是支持的配置字段`);
  }
  const enabled = source.enabled === undefined ? false : boolean(source.enabled, "global.takeoverRouting.enabled");
  const perProvider = source.perProvider === undefined ? false : boolean(source.perProvider, "global.takeoverRouting.perProvider");
  const provider: TakeoverRoutingConfig["provider"] = {};
  if (source.provider !== undefined) {
    const entry = object(source.provider, "global.takeoverRouting.provider");
    for (const key of Object.keys(entry)) if (key !== "name") throw new Error(`global.takeoverRouting.provider.${key} 不是支持的声明字段`);
    if (entry.name !== undefined) provider.name = nonEmpty(entry.name, "global.takeoverRouting.provider.name");
  }
  const order: string[] = [];
  if (source.order !== undefined) {
    if (!Array.isArray(source.order) || source.order.some((entry) => typeof entry !== "string" || !entry.trim())) {
      throw new Error("global.takeoverRouting.order 必须是供应商 ID 字符串数组");
    }
    for (const entry of source.order) if (!order.includes(entry.trim())) order.push(entry.trim());
  }
  const metadata = new Map<string, TakeoverModelMetadata>();
  if (source.metadata !== undefined) {
    for (const [alias, entry] of Object.entries(object(source.metadata, "global.takeoverRouting.metadata"))) {
      if (!alias.trim()) throw new Error("global.takeoverRouting.metadata 的模型别名不能为空");
      metadata.set(alias, parseMetadata(entry, alias));
    }
  }
  return { enabled, perProvider, provider, order, metadata };
}

export function publicModelId(config: TakeoverRoutingConfig, providerId: string, alias: string): string {
  return config.perProvider ? `${providerId}/${alias}` : alias;
}

export function effectiveRouteOrder({ perProvider, order }: TakeoverRoutingConfig, providerIds: string[]): string[] {
  if (perProvider) return providerIds;
  const available = new Set(providerIds);
  const result = order.filter((id, index) => available.has(id) && order.indexOf(id) === index);
  for (const id of providerIds) if (!result.includes(id)) result.push(id);
  return result;
}

export function takeoverStateDir() {
  return resolve(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "magpie-autocompact", "_takeover");
}

