import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { RequestHistoryStore } from "./request-history.ts";

export const FAILURE_BODY_LIMIT = 64 * 1024;
const sensitive = /authorization|cookie|token|key|secret|password|registration|attestation|installation-id|chatgpt-account-id/i;
const credential = /("(?:authorization|password|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|cookie|x-codex-installation-id)"\s*:\s*)"(?:[^"\\]|\\.)*(?:"|$)/gi;

export const failureTrace = new AsyncLocalStorage<FailureTrace>();

// One context per public request, shared by its fallback attempts. The gateway
// stream is observed by the runtime's existing reader, without a second consumer.
export class FailureTrace {
  id = randomUUID();
  inbound: Headers;
  input: string | null = null;
  outbound?: { headers: Headers; body: string | null; url: string };
  upstream?: { headers: Headers; status: number };
  failed = false;
  private secrets: Set<string>;
  private decoder = new TextDecoder();
  private output = "";
  private readonly store: RequestHistoryStore;
  private readonly provider: string;
  private readonly account: string;
  private readonly method: string;
  private readonly url: string;

  constructor(store: RequestHistoryStore, provider: string, account: string, request: Request, secrets: Set<string>) {
    this.store = store;
    this.provider = provider;
    this.account = account;
    this.method = request.method;
    this.url = request.url;
    this.inbound = request.headers;
    this.secrets = secrets;
  }

  text(value: string | null) {
    if (value === null) return null;
    let text = value.slice(0, FAILURE_BODY_LIMIT).replace(credential, '$1"[REDACTED]"')
      .replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]")
      .replace(/([?&](?:api[_-]?key|token|access_token|secret)=)[^&\s"]+/gi, "$1[REDACTED]");
    for (const secret of this.secrets) if (secret && text.includes(secret)) text = text.split(secret).join("[REDACTED]");
    return text;
  }

  headers(source: Headers | Record<string, string> | null) {
    if (!source) return null;
    return Object.fromEntries([...new Headers(source)].map(([key, value]) =>
      [key, sensitive.test(key) ? "[REDACTED]" : this.text(value.slice(0, 4096))!]));
  }

  captureInput(value: string) {
    this.input ??= value.slice(0, FAILURE_BODY_LIMIT);
  }

  attempt(url: string, init: RequestInit) {
    this.upstream = undefined;
    this.outbound = { url, headers: new Headers(init.headers),
      body: typeof init.body === "string" ? init.body.slice(0, FAILURE_BODY_LIMIT) : null };
    if (this.input === null && init.body instanceof Uint8Array && this.inbound.get("content-type")?.includes("application/json"))
      this.outbound.body = new TextDecoder().decode(init.body.subarray(0, FAILURE_BODY_LIMIT));
    if (this.outbound.body !== null) this.captureInput(this.outbound.body);
  }

  append(bytes: Uint8Array) {
    if (this.output.length < FAILURE_BODY_LIMIT)
      this.output += this.decoder.decode(bytes.subarray(0, FAILURE_BODY_LIMIT - this.output.length), { stream: true });
  }

  async finish(response: Response) {
    if (!this.failed && (response.ok || response.status === 499)) return;
    try {
      if (!this.failed) await failureTrace.run(this, () => this.store.recordFailure(this.provider, this.account, {
        method: this.method, url: this.url, error: "gateway_error", errorMessage: response.statusText || `HTTP ${response.status}`,
        status: null, contentType: null, requestHeaders: null, requestBody: null, responseHeaders: null, responseBody: null,
      }));
      await this.store.completeGateway(this.id, response.status, this.headers(response.headers)!,
        response.body ? this.text(this.output + this.decoder.decode()) : null);
    } catch { /* Diagnostics must not change response delivery. */ }
  }
}
