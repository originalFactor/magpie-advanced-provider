import { ConfigMigrationError, configVersion, migrateOptions } from "./config-migration.ts";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDirectory, securePrivateFile } from "./private-files.ts";
import { configurations, parseVirtualPoolKeyId, prepareRuntime, resolveVirtualPoolAccount, type ProviderOptions, type ProviderRuntime } from "./provider-runtime.ts";
import { providerAccounts, type ProviderAccount } from "./provider-config.ts";
import { writePrivateFile, PrivateWriteError } from "./session-store.ts";
import { serviceDirectory, type OverviewRange } from "./service-contract.ts";
import { exportProviderOptions } from "./config-export.ts";
import type { TelegramBinding } from "./telegram/client.ts";
import type { TelegramLogins } from "./telegram/login.ts";

export { serviceDirectory };

export class ConfigurationError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

function importedOptions(value: unknown): ProviderOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConfigurationError(422, "配置校验失败，请检查配置");
  const { pagePort: _port, ...input } = value as ProviderOptions;
  const options = structuredClone(migrateOptions(input)) as ProviderOptions;
  const strip = (layer: unknown) => {
    if (layer && typeof layer === "object" && !Array.isArray(layer)) delete (layer as Record<string, unknown>).advancedAutoCheckin;
  };
  strip(options.defaultTemplate);
  for (const layers of [options.templates, options.providers]) {
    if (layers && typeof layers === "object" && !Array.isArray(layers)) for (const layer of Object.values(layers)) strip(layer);
  }
  return options;
}

async function persistOptions(path: string, options: ProviderOptions): Promise<void> {
  try {
    await writePrivateFile(path, JSON.stringify(options, null, 2) + "\n");
  } catch (error) {
    if (!(error instanceof PrivateWriteError && error.committed)) throw error;
    console.warn("[advanced-provider] 配置已提交，目录同步失败");
  }
}

export async function readOptions(directory: string): Promise<ProviderOptions> {
  const path = join(directory, "options.json");
  try {
    await ensurePrivateDirectory(directory);
    try { await securePrivateFile(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: configVersion, providers: {} }; throw error; }
    const raw = JSON.parse(await readFile(path, "utf8"));
    const options = importedOptions(raw);
    // Preparation is side-effect free; callers receive the layered JSON.
    prepareRuntime(options);
    if (raw.version !== configVersion || raw.takeoverRouting?.headers !== undefined || raw.takeoverRouting?.body !== undefined) {
      await persistOptions(path, options);
    }
    return options;
  } catch (error) {
    const category = error instanceof ConfigMigrationError ? error.message : error instanceof SyntaxError ? "JSON 无效" : error instanceof ConfigurationError ? "配置无效"
      : ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "") ? "权限错误" : "读取或校验失败";
    throw new Error(`${path}：${category}`);
  }
}

export interface ServiceSnapshot {
  options: ProviderOptions;
  revision: string;
  registrationRevision: string;
  runtime: ProviderRuntime;
}

type PageLayout = { provider: boolean; template: boolean; overviewRange: OverviewRange };

export function isOverviewRange(value: unknown): value is OverviewRange {
  return value === "24h" || value === "7d" || value === "30d";
}

async function readLayout(path: string): Promise<PageLayout> {
  try {
    await securePrivateFile(path);
    const data = JSON.parse(await readFile(path, "utf8"));
    return {
      provider: data?.provider === true, template: data?.template === true,
      overviewRange: isOverviewRange(data?.overviewRange) ? data.overviewRange : "30d",
    };
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { provider: false, template: false, overviewRange: "30d" };
  }
}

export interface ServiceState {
  readonly layout: PageLayout;
  saveLayout(change: Partial<PageLayout>): Promise<void>;
  readonly current: ServiceSnapshot;
  save(options: ProviderOptions, revision: string): Promise<{ options: ProviderOptions; revision: string; registrationChanged: boolean }>;
  exportOptions(): Promise<{ options: ProviderOptions; revision: string; warnings: string[] }>;
  activate(): void;
  close(): Promise<void>;
}

function withCheckinCredential(options: ProviderOptions, account: ProviderAccount, previous: string, credential: string): ProviderOptions {
  const id = account.config.id;
  const effective = configurations(options).find(provider => provider.id === id)!;
  const target = parseVirtualPoolKeyId(account.keyId);
  const accounts = providerAccounts(effective, id);
  const index = accounts.findIndex(item => item.keyId === (target?.keyId ?? account.keyId));
  const resolved = target ? resolveVirtualPoolAccount(effective, id, account.keyId) : accounts[index];
  if (!resolved || (resolved.config.cred ?? "") !== previous) throw new ConfigurationError(409, "签到凭据已被修改");

  const source = effective.key ?? effective.apiKey;
  const entries = structuredClone(Array.isArray(source) ? source : [source]);
  const entry = entries[index]!;
  if (target) {
    if (typeof entry !== "object" || !("keys" in entry)) throw new ConfigurationError(409, "签到账号池已被修改");
    // Virtual slots enumerate unique API keys; the first matching binding owns its credential.
    const member = entry.keys.findIndex(value =>
      (typeof value === "string" ? value : value.key).trim() === resolved.config.key);
    const binding = entry.keys[member];
    entry.keys[member] = typeof binding === "string" ? { key: binding, cred: credential } : { ...binding, cred: credential };
  } else {
    entries[index] = typeof entry === "string" ? { key: entry, cred: credential } : { ...entry, cred: credential };
  }
  const key = Array.isArray(source) ? entries : entries[0];
  const provider = { ...options.providers![id] };
  if (effective.key !== undefined) provider.key = key;
  if (effective.apiKey !== undefined) provider.apiKey = key;
  return { ...options, providers: { ...options.providers, [id]: provider } };
}

export async function createServiceState(directory: string, logins: TelegramLogins): Promise<ServiceState> {
  const options = await readOptions(directory);
  const layoutPath = join(directory, "page-layout.json");
  let layout = await readLayout(layoutPath);
  let pending = Promise.resolve();
  let closing = false, activated = false;
  const enqueue = <T>(write: () => Promise<T>): Promise<T> => {
    const operation = pending.then(write);
    pending = operation.then(() => {}, () => {});
    return operation;
  };
  const path = join(directory, "options.json");
  const sessions = logins.sessions;
  async function migrateSessions(registry?: TelegramAccounts) {
    const migrated: TelegramBinding[] = [];
    if (registry) {
      const { apiId, apiHash } = registry;
      for (const id of registry.accounts) {
        const binding = { apiId, apiHash, id };
        try {
          const saved = await sessions.legacy(binding);
          if (!saved) continue;
          const records = registry.sessions ??= {};
          if (!Object.hasOwn(records, id)) records[id] = saved;
          migrated.push(binding);
        } catch {
          console.warn("[advanced-provider] Telegram 旧登录记录读取失败，已保留原文件");
        }
      }
    }
    return migrated;
  }
  async function cleanupSessions(bindings: TelegramBinding[]) {
    for (const binding of bindings) {
      await sessions.removeLegacy(binding).catch(() => console.warn("[advanced-provider] Telegram 旧登录记录清理失败"));
    }
  }
  const migrated = await migrateSessions(options.telegramAccounts);
  if (migrated.length) {
    await persistOptions(path, options);
    await cleanupSessions(migrated);
  }
  const makeRuntime = (value: ProviderOptions): ProviderRuntime => {
    const runtime = prepareRuntime(value, { requestHistoryFile: join(directory, "request-history", "requests.sqlite"),
      saveCheckinCredential: (account, previous, credential, signal) => enqueue(async () => {
        signal.throwIfAborted();
        if (closing || current.runtime !== runtime) throw new ConfigurationError(409, "签到配置已更新或服务正在停止");
        const options = withCheckinCredential(current.options, account, previous, credential);
        await persistOptions(path, options);
        current = { ...current, options, revision: randomUUID() };
      }),
    });
    return runtime;
  };
  let current: ServiceSnapshot = { options, revision: randomUUID(), registrationRevision: randomUUID(), runtime: makeRuntime(options) };
  function registryFor({ apiId, apiHash, id }: TelegramBinding) {
    const registry = current.options.telegramAccounts;
    if (registry?.apiId !== apiId || registry.apiHash !== apiHash || !registry.accounts.includes(id))
      throw new ConfigurationError(409, "Telegram 账号配置已更新");
    return registry;
  }
  sessions.config = {
    read(binding) {
      const records = registryFor(binding).sessions;
      return records && Object.hasOwn(records, binding.id) ? records[binding.id] : undefined;
    },
    write: (binding, value, signal) => enqueue(async () => {
      signal?.throwIfAborted();
      if (closing) throw new ConfigurationError(503, "服务正在停止");
      const registry = registryFor(binding);
      const records = { ...registry.sessions };
      if (value) records[binding.id] = value;
      else delete records[binding.id];
      const next = Object.keys(records).length ? records : undefined;
      await persistOptions(path, { ...current.options, telegramAccounts: { ...registry, sessions: next } });
      // Cached check-in handlers share this registry. Publish only after the atomic write.
      registry.sessions = next;
    }),
  };
  const retired = new Set<Promise<void>>();
  logins.configure(options.telegramAccounts);
  return {
    get layout() { return layout; },
    saveLayout(change) {
      return enqueue(async () => {
        const next = { ...layout, ...change };
        await writePrivateFile(layoutPath, JSON.stringify(next));
        layout = next;
      });
    },
    get current() { return current; },
    async exportOptions() {
      const snapshot = { options: structuredClone(current.options), revision: current.revision };
      const exported = await exportProviderOptions(snapshot.options);
      return { ...exported, revision: snapshot.revision };
    },
    activate() { activated = true; current.runtime.activate(); },
    save(input, revision) {
      return enqueue(async () => {
        if (closing) throw new ConfigurationError(503, "服务正在停止");
        if (revision !== current.revision) throw new ConfigurationError(409, "配置已被修改，请复制草稿后刷新页面");
        let options: ProviderOptions, runtime: ProviderRuntime;
        try { options = importedOptions(input); runtime = makeRuntime(options); }
        catch { throw new ConfigurationError(422, "配置校验失败，请检查配置"); }
        // Editor drafts omit login secrets. Keep only unchanged app/account bindings.
        const registry = options.telegramAccounts;
        const previous = current.options.telegramAccounts;
        if (registry && !registry.sessions && previous?.sessions && registry.apiId === previous.apiId && registry.apiHash === previous.apiHash) {
          const retained = Object.entries(previous.sessions).filter(([id]) => registry.accounts.includes(id));
          if (retained.length) registry.sessions = Object.fromEntries(retained);
        }
        const migrated = await migrateSessions(registry);
        try {
          await persistOptions(path, options);
          await cleanupSessions(migrated);
        } catch {
          await runtime.retire();
          throw new ConfigurationError(500, "私有配置保存失败");
        }
        const old = current.runtime;
        const registrationChanged = old.registrationShape !== runtime.registrationShape;
        current = { options, revision: randomUUID(), registrationRevision: registrationChanged ? randomUUID() : current.registrationRevision, runtime };
        logins.configure(options.telegramAccounts);
        const retiring = old.retire();
        retired.add(retiring);
        retiring.finally(() => retired.delete(retiring)).catch(() => {});
        if (activated) runtime.activate();
        return { options: structuredClone(options), revision: current.revision, registrationChanged };
      });
    },
    async close() {
      closing = true;
      await pending;
      logins.close();
      await Promise.all([current.runtime.retire(), ...retired]);
    },
  };
}
