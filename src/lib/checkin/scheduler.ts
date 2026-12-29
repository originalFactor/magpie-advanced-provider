import { join } from "node:path";
import { createProviderCheckin, type ProviderCheckin } from "../provider-checkin.ts";
import { providerStateDir, type ProviderAccount } from "../provider-config.ts";
import { hash, SessionLocks, SessionStore } from "../session-store.ts";
import type { TelegramBinding } from "../telegram/client.ts";
import { writeCheckinStatus } from "./status.ts";
import type { CheckinResult } from "./types.ts";

export interface ScheduledCheckin {
  account: ProviderAccount;
  telegram?: TelegramBinding;
  checkin?: ProviderCheckin;
  currentAccount?: () => ProviderAccount;
  baseURL: string;
  matches: (date: Date) => boolean;
  nextAt?: () => number | undefined;
  onResult?: (result: CheckinResult) => void;
}

const prefix = "[magpie-advanced-provider] advanced-checkin";
const minuteMs = 60_000;
const checkinConcurrency = 4;

function prepare({ account, telegram, checkin = createProviderCheckin(account.config, telegram), currentAccount = () => account,
  baseURL, matches, nextAt, onResult }: ScheduledCheckin) {
  const { config, keyId } = account;
  const directory = join(providerStateDir(config), "checkin-schedule");
  const store = new SessionStore(directory), locks = new SessionLocks(directory);
  const id = hash(JSON.stringify([config.id, baseURL, keyId, config.cred!.trim()]));
  return { matches, async run(minute: number, signal: AbortSignal) {
    const expired = () => signal.aborted || Math.floor(Date.now() / minuteMs) !== minute;
    try {
      await store.start();
      await locks.run(id, signal, async () => {
        if (expired()) return;
        const saved = await store.get("advanced-checkin", "attempt", id);
        if (saved !== null) {
          if (!Number.isSafeInteger(saved.minute) || saved.minute < 0) throw new Error("Invalid checkin minute");
          if (saved.minute >= minute) return;
        }
        // Reserve before dispatch: a crash can lose an attempt, never replay it.
        if (expired()) return;
        await store.put("advanced-checkin", "attempt", id, { minute });
        if (expired()) return;
        const result = await checkin();
        onResult?.(result);
        await writeCheckinStatus(currentAccount(), baseURL, result, nextAt?.());
        if (result.outcome === "failed") console.warn(prefix, config.id, keyId, result.outcome);
        else console.info(prefix, config.id, keyId, result.outcome);
      });
    } catch (error) {
      if (signal.aborted && error === signal.reason) return;
      console.warn(prefix, config.id, keyId, "state-error");
    }
  } };
}

export class CheckinScheduler {
  private readonly jobs;
  private readonly controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private readonly active = new Set<Promise<void>>();

  constructor(jobs: readonly ScheduledCheckin[]) {
    this.jobs = jobs.map(prepare);
  }

  start(): void {
    if (this.timer !== undefined || this.controller.signal.aborted) return;
    const wake = () => {
      this.timer = setTimeout(wake, minuteMs - Date.now() % minuteMs);
      this.timer.unref?.();
      void this.runDue();
    };
    this.timer = setTimeout(wake, 0);
    this.timer.unref?.();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.controller.abort();
  }

  async runDue(): Promise<void> {
    if (this.controller.signal.aborted) return;
    const now = Date.now(), date = new Date(now), minute = Math.floor(now / minuteMs);
    const due = this.jobs.filter((job) => job.matches(date));
    if (!due.length) return;
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(minuteMs - now % minuteMs)]);
    let next = 0;
    const task = Promise.all(Array.from({ length: Math.min(checkinConcurrency, due.length) }, async () => {
      for (;;) {
        if (signal.aborted) return;
        const job = due[next++];
        if (!job) return;
        await job.run(minute, signal);
      }
    })).then(() => {});
    this.active.add(task);
    try { await task; } finally { this.active.delete(task); }
  }

  async close(): Promise<void> {
    this.stop();
    await Promise.allSettled(this.active);
  }
}
