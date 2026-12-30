import { readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDirectory } from "./private-files.ts";
import { hash, writePrivateFile } from "./session-store.ts";
import type { CapabilityRecord, CapabilityScope, ProviderCapability } from "./service-contract.ts";
export type { CapabilityRecord, CapabilityScope, ProviderCapability, NativeCapability } from "./service-contract.ts";

const identityHeaders = ["authorization", "api-key", "x-api-key", "openai-organization", "openai-project", "chatgpt-account-id", "openai-beta"];
const capabilities = new Set<ProviderCapability>(["websocket", "compaction_trigger", "/responses/compact"]);

// Only an explicit capability rejection survives a request. Authentication,
// rate limits, timeouts and server failures keep their normal retry behavior.
export function unsupportedCapability(capability: ProviderCapability, error: { status?: number; code?: string; message?: string }): boolean {
  if ([404, 405, 501].includes(error.status ?? 0)) return true;
  if (capability === "websocket") return error.status === 200 || error.status === 426;
  if (error.status !== undefined && error.status !== 400 && error.status !== 422) return false;
  const detail = `${error.code ?? ""} ${error.message ?? ""}`;
  return /(?:compaction|compact(?:ion)?_trigger|responses\/compact)/i.test(detail)
    && /unsupported|not.support|not.implemented|unknown|unrecognized|invalid.(?:value|type)|not.allowed|不支持/i.test(detail);
}

export class ProviderCapabilities {
  readonly directory: string;
  private readonly provider: string;
  private warned = false;

  constructor(directory: string, provider: string) {
    this.directory = join(directory, "capabilities", provider);
    this.provider = provider;
  }

  scope(capability: ProviderCapability, url: string | URL, headers: HeadersInit | undefined, model?: string): CapabilityScope {
    const target = new URL(String(url)), identity = new Headers(headers);
    const id = hash(JSON.stringify([this.provider, capability, target.href, model, ...identityHeaders.map(name => identity.get(name))]));
    // Public records contain no URL credentials, query parameters or API keys.
    return { id, capability, url: target.origin + target.pathname, ...(model === undefined ? {} : { model }) };
  }

  private async read(id: string): Promise<CapabilityRecord | undefined> {
    try {
      const record = JSON.parse(await readFile(join(this.directory, id + ".json"), "utf8"));
      if (record?.id !== id || !capabilities.has(record.capability) || typeof record.url !== "string"
        || typeof record.supported !== "boolean" || !Number.isFinite(record.checkedAt)
        || (record.model !== undefined && typeof record.model !== "string")) return;
      return { id, capability: record.capability, url: record.url, supported: record.supported,
        checkedAt: record.checkedAt, ...(record.model === undefined ? {} : { model: record.model }) };
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  async supported(scope: CapabilityScope): Promise<boolean | undefined> {
    try { return (await this.read(scope.id))?.supported; }
    catch { this.warn(); return; }
  }

  async record(scope: CapabilityScope, supported: boolean): Promise<void> {
    try {
      if (await this.supported(scope) === supported) return;
      await ensurePrivateDirectory(this.directory);
      await writePrivateFile(join(this.directory, scope.id + ".json"), JSON.stringify({ ...scope, supported, checkedAt: Date.now() }));
    } catch { this.warn(); }
  }

  async list(): Promise<CapabilityRecord[]> {
    let names: string[];
    try { names = await readdir(this.directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const records = await Promise.all(names.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => this.read(name.slice(0, -5))));
    return records.filter((record): record is CapabilityRecord => !!record).sort((a, b) => b.checkedAt - a.checkedAt);
  }

  async remove(id: string): Promise<void> {
    try { await unlink(join(this.directory, id + ".json")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }

  private warn() {
    if (this.warned) return;
    this.warned = true;
    console.warn("[advanced-provider] 供应商能力标记读写失败");
  }
}
