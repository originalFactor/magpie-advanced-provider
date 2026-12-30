import { rm } from "node:fs/promises";
import { providerStateDir } from "../provider-config.ts";
import { hash, SessionLocks, SessionStore } from "../session-store.ts";
import type { TelegramBinding } from "./client.ts";
import "../../../page/telegram-config.js";

const key = ({ apiId, apiHash, id }: TelegramBinding) => hash(JSON.stringify([apiId, apiHash, id]));

function validate(value: TelegramSession) {
  if (!globalThis.AutocompactTelegramConfig.validSession(value)) throw new Error("无效的 Telegram 登录记录");
}

export class TelegramSessions {
  config?: {
    read(binding: TelegramBinding): TelegramSession | undefined;
    write(binding: TelegramBinding, value: TelegramSession | null, signal?: AbortSignal): Promise<void>;
  };
  private readonly store: SessionStore;
  private readonly locks: SessionLocks;

  constructor(directory = providerStateDir({}, "_telegram")) {
    this.store = new SessionStore(directory);
    this.locks = new SessionLocks(directory);
  }

  // Status can read an atomic snapshot without waiting for a QR login or script.
  async read(binding: TelegramBinding): Promise<TelegramSession | null> {
    if (binding.savedSession) return binding.savedSession() ?? null;
    const saved = this.config?.read(binding);
    return saved ?? this.legacy(binding);
  }

  async legacy(binding: TelegramBinding): Promise<TelegramSession | null> {
    const value = await this.store.get<TelegramSession>("telegram", "user", key(binding));
    if (value !== null) validate(value);
    return value;
  }

  async save(binding: TelegramBinding, value: TelegramSession): Promise<void> {
    validate(value);
    if (this.config) return this.config.write(binding, value);
    await this.store.start();
    await this.store.put("telegram", "user", key(binding), value);
  }

  run<T>(binding: TelegramBinding, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    return this.locks.run(key(binding), signal, fn);
  }

  removeLegacy(binding: TelegramBinding) {
    return rm(this.store.path("telegram", "user", key(binding)), { force: true });
  }

  forget(binding: TelegramBinding, signal: AbortSignal): Promise<void> {
    return this.run(binding, signal, async () => {
      await this.removeLegacy(binding);
      await this.config?.write(binding, null, signal);
    });
  }
}
