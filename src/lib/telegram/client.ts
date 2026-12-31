import type * as Teleproto from "teleproto";
import { createProxyResolver, type ProxyConfig } from "../provider-proxy.ts";

export interface TelegramBinding {
  proxy?: ProxyConfig;
  id: string;
  apiId: number;
  apiHash: string;
  savedSession?: () => TelegramSession | undefined;
}

export class TelegramProxyError extends Error {
  constructor() { super("请检查服务的代理设置"); }
}

function proxyTransport({ HttpProxyTransport, SocksTransport }: typeof Teleproto, selected?: string | null) {
  const env = process.env;
  const address = selected === undefined ? env.ALL_PROXY || env.all_proxy || env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy : selected;
  if (!address) return;

  let url: URL, username: string | undefined, password: string | undefined;
  try {
    url = new URL(address);
    if (url.username || url.password) {
      username = decodeURIComponent(url.username);
      password = decodeURIComponent(url.password);
    }
  } catch {
    // URL errors can include the entire proxy URL, including credentials.
    throw new TelegramProxyError();
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host || url.port === "0") throw new TelegramProxyError();
  if (url.protocol === "http:" || url.protocol === "https:") {
    const tls = url.protocol === "https:";
    return new HttpProxyTransport({ host, port: Number(url.port || (tls ? 443 : 80)), tls, username, password });
  }
  if (url.protocol === "socks5:" || url.protocol === "socks5h:") {
    return new SocksTransport({ host, port: Number(url.port || 1080), version: 5, username, password });
  }
  throw new TelegramProxyError();
}

export async function createClient(binding: TelegramBinding, saved: string): Promise<Teleproto.TelegramClient> {
  // Provider registration and ordinary check-ins must not load the Telegram SDK.
  const [sdk, { StringSession }, { Logger, LogLevel }] = await Promise.all([
    import("teleproto"), import("teleproto/sessions"), import("teleproto/extensions/Logger"),
  ]);
  let selected: string | null | undefined;
  try { selected = binding.proxy ? (await createProxyResolver(binding.proxy)(new URL("https://api.telegram.org")))?.href ?? null : undefined; }
  catch { throw new TelegramProxyError(); }
  return new sdk.TelegramClient(new StringSession(saved), binding.apiId, binding.apiHash, {
    transport: proxyTransport(sdk, selected),
    baseLogger: new Logger(LogLevel.NONE), autoReconnect: false, connectionRetries: 1,
    requestRetries: 1, floodSleepThreshold: 0, timeout: 5,
  });
}
