import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createClient, createWafState, withWaf, type WaferClient, type WafFetchHandler } from "wafer-ts";
import { accountHeaders, protocolOf, providerBaseURLs, providerCredentials, type CheckinConfig, type ProviderConfig } from "./provider-config.ts";
import { executePreset } from "./checkin/executor.ts";
import { presets } from "./checkin/registry.ts";
import type { CheckinPreset } from "./checkin/sdk.ts";
import type { CheckinContext, CheckinResult } from "./checkin/types.ts";
import { telegramFailure, withTelegram } from "./telegram/actions.ts";
import type { TelegramBinding } from "./telegram/client.ts";
import type { JsonObject } from "./types.ts";

type ScriptCheckin = (ctx: CheckinContext) => unknown;
type Handler = CheckinPreset | ScriptCheckin;
export type ProviderCheckin = (getAuth?: unknown, provider?: unknown) => Promise<CheckinResult>;

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const AsyncFunction: new (name: string, body: string) => ScriptCheckin = Object.getPrototypeOf(async function () {}).constructor;
const OUTCOMES: readonly CheckinResult["outcome"][] = ["claimed", "done", "ineligible", "inactive", "captcha", "failed"];
const failed = (message: string): CheckinResult => ({ outcome: "failed", message });
let uploadSequence = 0;

function checkinResult(value: unknown, secrets: string[]): CheckinResult {
  const result = value as JsonObject | null | undefined;
  if (!result || typeof result !== "object" || !OUTCOMES.includes(result.outcome)) return failed("签到代码未返回有效的 outcome");
  const output: CheckinResult = { outcome: result.outcome };
  // Only forward the documented host fields, never arbitrary script data.
  if (typeof result.message === "string") {
    output.message = [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length)
      .reduce((message, secret) => message.split(secret).join("[REDACTED]"), result.message).slice(0, 2000);
  }
  for (const field of ["credit", "streak"] as const) if (typeof result[field] === "number" && Number.isFinite(result[field]) && result[field] >= 0) output[field] = result[field];
  const until = typeof result.until === "number" ? result.until : typeof result.until === "string" ? Date.parse(result.until) : NaN;
  if (Number.isFinite(until) && until > 0 && until <= 8640000000000000) output.until = new Date(until).toISOString();
  return output;
}

// Trusted administrator code, not a sandbox. No import, compilation, network or
// user code runs until the native hook or scheduler invokes the handler.
export function createProviderCheckin(config: ProviderConfig & { id: string }, binding?: TelegramBinding) {
  const checkin = config.checkin as CheckinConfig;
  let handler: Handler | undefined, pending: Promise<CheckinResult> | undefined, uploadURL: string | undefined;
  const load = async (): Promise<Handler> => {
    if (handler) return handler;
    if (checkin.type === "preset") handler = await presets.get(checkin.preset)!.load();
    else if (checkin.type === "code") handler = new AsyncFunction("ctx", `"use strict";\n${checkin.source}`);
    else {
      // A unique URL keeps module-level state private to this provider instance;
      // reuse it on later calls so the native import cache still applies.
      const specifier = checkin.type === "upload"
        ? uploadURL ??= `data:text/javascript;base64,${Buffer.from(checkin.source, "utf8").toString("base64")}#checkin-${++uploadSequence}`
        : pathToFileURL(resolve(PACKAGE_ROOT, checkin.source.trim())).href;
      // The administrator supplies the module path or uploaded source at runtime.
      const module = await import(specifier);
      if (typeof module.default !== "function") throw new Error("Missing default checkin function");
      handler = module.default as ScriptCheckin;
    }
    return handler;
  };
  const run = async (provider: unknown) => {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let wafer: WaferClient | undefined;
    try {
      const baseURLs = providerBaseURLs(config), keys = providerCredentials(config, config.id), protocol = protocolOf(config);
      const fixedHeaders = new Headers(config.headers ?? {});
      for (const [name, value] of Object.entries(checkin.headers ?? {})) fixedHeaders.set(name, value);
      fixedHeaders.delete("authorization"); fixedHeaders.delete("x-api-key"); fixedHeaders.delete("api-key");
      fixedHeaders.delete("cookie"); fixedHeaders.delete("proxy-authorization");
      const headers = accountHeaders(fixedHeaders, keys[0], protocol);
      const credential = typeof config.cred === "string" ? config.cred : "";
      const refreshToken = checkin.refreshToken ?? "";
      const secrets = [...keys, ...Object.values(config.headers ?? {}), ...Object.values(checkin.headers ?? {}),
        credential, credential.trim(), credential.trim().replace(/^Bearer\s+/i, ""), refreshToken, refreshToken.trim()];
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error("Checkin timed out")); }, checkin.timeoutMs ?? 30000);
      });
      const execute = async () => {
        const action = await load();
        controller.signal.throwIfAborted();
        const wafState = createWafState();
        const http = wafer = createClient({
          transport: (input, init) => {
            const target = input instanceof Request ? input.url : String(input);
            const fetchImpl: WafFetchHandler = (url, options) => fetch(new Request(url, options), { ...options,
                ...(config.http1Only === true ? { protocol: "http1.1" } : {}),
                ...(config.rejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
              } as RequestInit);
            return withWaf(target, init, { fetchImpl, state: wafState });
          },
          timeout: checkin.timeoutMs ?? 30000,
          solveChallenges: false,
          retries: 0,
        });
        const request: CheckinContext["fetch"] = async (input, init) => {
          const target = input instanceof Request ? input : new URL(String(input), baseURLs[0]);
          const req = new Request(target, init);
          const requestHeaders = new Headers(fixedHeaders);
          for (const [name, value] of req.headers) requestHeaders.set(name, value);
          const body = init?.body != null && !(init.body instanceof ReadableStream) && !(init.body instanceof FormData)
            ? init.body : req.body ? await req.arrayBuffer() : undefined;
          const result = await http.fetch(req.url, {
            method: req.method,
            headers: requestHeaders,
            ...(body === undefined ? {} : { body }),
            signal: AbortSignal.any([controller.signal, req.signal]),
            redirect: "error",
          });
          const response = new Response(result.body, {
            status: result.status, statusText: result.statusText, headers: [...result.headers.entries()],
          });
          Object.defineProperty(response, "url", { value: result.url });
          return response;
        };
        const context: CheckinContext = { id: config.id, baseURL: baseURLs[0].replace(/\/$/, ""), baseURLs, protocol,
          key: keys[0], keys, credential, refreshToken, headers, provider: provider === undefined ? undefined : structuredClone(provider),
          signal: controller.signal, fetch: request };
        const invoke = async (telegram?: CheckinContext["telegram"]) => {
          if (telegram) context.telegram = telegram;
          return typeof action === "function" ? action(context) : executePreset(action, config, context, secrets);
        };
        const result = binding ? await withTelegram(binding, controller.signal, secrets, invoke) : await invoke();
        return checkinResult(result, secrets);
      };
      return await Promise.race([deadline, execute()]);
    } catch (error) {
      if (controller.signal.aborted) return failed("签到超时，请检查签到代码或上游服务");
      return failed(telegramFailure(error) ?? "签到执行失败，请检查签到代码或上游服务");
    } finally {
      clearTimeout(timer);
      controller.abort();
      await wafer?.close();
    }
  };
  return (_getAuth?: unknown, provider?: unknown) => {
    if (!pending) pending = run(provider).finally(() => { pending = undefined; });
    return pending;
  };
}
