import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export interface ProxyConfig {
  mode?: "direct" | "system" | "magpie" | "custom";
  url?: string;
}

export type ProxyResolver = (target: URL) => Promise<URL | undefined>;
const run = promisify(execFile);

function proxyURL(value: string): URL {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.port === "0"
      || url.pathname !== "/" || url.search || url.hash) throw new Error();
    decodeURIComponent(url.username); decodeURIComponent(url.password);
    return url;
  } catch { throw new Error("代理地址必须是完整的 HTTP(S) 地址，可包含用户名和密码"); }
}

export function validateProxy(value: unknown): void {
  if (value === undefined) return;
  const config = value as ProxyConfig;
  if (!config || typeof config !== "object" || Array.isArray(config)
    || (config.mode !== undefined && !["direct", "system", "magpie", "custom"].includes(config.mode))) throw new Error("proxy.mode 必须是 direct、system、magpie 或 custom");
  if (config.url !== undefined && typeof config.url !== "string") throw new Error("proxy.url 必须是字符串");
  if (config.url !== undefined || config.mode === "custom") proxyURL(config.url ?? "");
}

export function proxySecrets(config?: ProxyConfig): string[] {
  if (!config?.url) return [];
  const url = new URL(config.url);
  return [config.url, url.href, url.username, url.password, decodeURIComponent(url.username), decodeURIComponent(url.password)].filter(Boolean);
}

function envValue(env: Record<string, string | undefined>, name: string) {
  return env[name.toLowerCase()] ?? env[name];
}

export function bypassProxy(target: URL, rules: string): boolean {
  const secure = target.protocol === "https:" || target.protocol === "wss:";
  const port = target.port || (secure ? "443" : "80");
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return rules.split(/[\s,;]+/).filter(Boolean).some(entry => {
    if (entry === "*") return true;
    if (entry === "<local>") return !host.includes(".") && !host.includes(":");
    const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(entry.toLowerCase());
    if (!match || (match[2] && match[2] !== port)) return false;
    const name = match[1].replace(/^\[|\]$/g, "").replace(/^\*?\./, "");
    if (name.includes("*")) return new RegExp("^" + name.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\$&")).join(".*") + "$").test(host);
    return host === name || host.endsWith("." + name);
  });
}

export function proxyFor(target: URL, env: Record<string, string | undefined>): URL | undefined {
  if (bypassProxy(target, envValue(env, "NO_PROXY") ?? "")) return;
  const secure = target.protocol === "https:" || target.protocol === "wss:";
  const raw = (secure ? envValue(env, "HTTPS_PROXY") : undefined)
    || envValue(env, "HTTP_PROXY") || envValue(env, "ALL_PROXY");
  return raw ? proxyURL(raw.includes("://") ? raw : "http://" + raw) : undefined;
}

interface SystemProxy { http?: string; https?: string; bypass?: string }
let systemCache: { until: number; value: Promise<SystemProxy> } | undefined;

async function readSystemProxy(): Promise<SystemProxy> {
  if (process.platform === "win32") {
    const { stdout } = await run("reg.exe", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"], { windowsHide: true, timeout: 3000 });
    const field = (name: string) => new RegExp(name + "\\s+REG_\\w+\\s+([^\\r\\n]+)").exec(stdout)?.[1].trim();
    if (field("ProxyEnable") !== "0x1") return {};
    const address = field("ProxyServer") ?? "";
    const entries = Object.fromEntries(address.split(";").filter(entry => entry.includes("=")).map(entry => {
      const at = entry.indexOf("=");
      return [entry.slice(0, at).trim(), entry.slice(at + 1).trim()];
    }));
    const fallback = address.includes("=") ? undefined : address;
    return { http: entries.http ?? fallback, https: entries.https ?? entries.http ?? fallback, bypass: field("ProxyOverride") };
  }
  if (process.platform === "darwin") {
    const { stdout } = await run("/usr/sbin/scutil", ["--proxy"], { timeout: 3000 });
    const field = (name: string) => new RegExp(name + "\\s*:\\s*([^\\r\\n]+)").exec(stdout)?.[1].trim();
    const address = (name: string) => field(name + "Enable") === "1" ? field(name + "Proxy") + ":" + field(name + "Port") : undefined;
    const bypass = /ExceptionsList\s*:\s*<array>\s*{([^}]+)}/.exec(stdout)?.[1].replace(/\d+\s*:/g, "");
    return { http: address("HTTP"), https: address("HTTPS"), bypass };
  }
  return {};
}

export interface ProxyDependencies {
  env?: Record<string, string | undefined>;
  system?: () => Promise<SystemProxy>;
  magpie?: () => Promise<unknown>;
}

export function createProxyResolver(config?: ProxyConfig, deps: ProxyDependencies = {}): ProxyResolver {
  const env = deps.env ?? process.env;
  const custom = config?.mode === "custom" ? new URL(config.url!) : undefined;
  const system = async (target: URL) => {
    if (["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].some(name => envValue(env, name))) return proxyFor(target, env);
    let settings: SystemProxy;
    if (deps.system) settings = await deps.system();
    else {
      if (!systemCache || systemCache.until < performance.now()) systemCache = { until: performance.now() + 5000, value: readSystemProxy() };
      settings = await systemCache.value;
    }
    return proxyFor(target, { HTTP_PROXY: settings.http, HTTPS_PROXY: settings.https,
      NO_PROXY: [settings.bypass, envValue(env, "NO_PROXY")].filter(Boolean).join(",") });
  };
  const magpie = deps.magpie ?? (async () => {
    try {
      const settings = JSON.parse(await readFile(join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie", "settings.json"), "utf8"));
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error();
      return settings.proxy;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw new Error("读取 Magpie 代理设置失败");
    }
  });
  return async target => {
    switch (config?.mode ?? "system") {
      case "direct": return undefined;
      case "custom": return custom;
      case "magpie": {
        const address = await magpie();
        if (address === undefined || address === "" || address === "system") return system(target);
        if (address === "direct" || address === "off") return undefined;
        if (typeof address !== "string") throw new Error("Magpie 代理设置无效");
        return proxyURL(address);
      }
      case "system": return system(target);
    }
  };
}
