import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { WebSocketLike } from "./websocket-frames.ts";

export function serviceDirectory(): string {
  return resolve(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "advanced-provider");
}

export interface ProviderDescriptor {
  id: string;
  name: string;
  npm: string;
  searches: boolean;
  manualModels: boolean;
  usage: boolean;
  accounts: { keyId: string; authKey: string; name?: string; npm?: string }[];
}

export interface ServiceClient {
  origin: string;
  manifest: { registrationRevision: string; slots: (ProviderDescriptor | null)[] };
  request(request: Request): Promise<Response>;
  connectWebSocket?(url: string, headers: Headers, signal?: AbortSignal): Promise<WebSocketLike>;
}

export const pageAssets: Record<string, string> = {
  "/index.html": "text/html", "/style.css": "text/css",
  "/presets.js": "text/javascript", "/checkin-cron.js": "text/javascript", "/telegram-config.js": "text/javascript",
  "/logic.js": "text/javascript", "/catalog.js": "text/javascript",
  "/service-bridge.js": "text/javascript", "/editor/app.js": "text/javascript",
};

export const serviceLockKey = "provider-service";
export type OverviewRange = "24h" | "7d" | "30d";
export type ProviderCapability = "websocket" | "compaction_trigger" | "/responses/compact";
export type NativeCapability = Exclude<ProviderCapability, "websocket">;
export interface CapabilityScope {
  id: string;
  capability: ProviderCapability;
  url: string;
  model?: string;
}
export interface CapabilityRecord extends CapabilityScope {
  supported: false;
  expiresAt: number;
  checkedAt: number;
}
export const serviceVersion = 20;
export const modelHeader = "x-advanced-provider-model";
export const staleMessage = "供应商注册已变更，请重新加载插件";
export const unavailableMessage = "高级供应商服务不可用，请重新加载插件";

export function cleanHeaders(source: Headers) {
  const headers = new Headers(source);
  for (const name of source.keys()) if (name.startsWith("x-magpie-")) headers.delete(name);
  if (/(?:^|\s)magpie\b/i.test(source.get("user-agent") ?? "")) headers.delete("user-agent");
  for (const name of (source.get("connection") ?? "").split(",")) if (name.trim()) headers.delete(name.trim());
  for (const name of ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length", "authorization", "cookie", "x-api-key", "api-key", "x-page-token", "x-service-token", "x-service-registration"]) headers.delete(name);
  return headers;
}
