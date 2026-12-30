// 页面共享的全局类型（原 src/page/bridge.d.ts）：logic.ts 与配置页 Vue 源码使用。
import type { JsonObject, Protocol } from "../lib/types.ts";
import type { BalanceMetadata } from "../lib/balance/types.ts";
import type { PresetMetadata } from "../lib/checkin/types.ts";

declare global {
  type PageObject = JsonObject;
  type PageProtocol = Protocol;
  type PagePreset = PresetMetadata;
  type TelegramSession = { session: string; userId: string };
  interface TelegramAccounts {
    apiId: number;
    apiHash: string;
    accounts: string[];
    sessions?: Record<string, TelegramSession>;
  }
  var AutocompactTelegramConfig: {
    validSession(value: unknown): boolean;
    problem(value: unknown): string | undefined;
    pagePort(value: unknown): number;
  };
  var BalancePresets: readonly BalanceMetadata[] | undefined;
  var CheckinPresets: readonly PagePreset[] | undefined;
  var AutocompactHost: { reload(): Promise<boolean> };
  var AutocompactCheckinCron: {
    defaultExpression: string;
    invalidMessage: string;
    parse(value: unknown): { fields: string[]; values: ReadonlySet<number>[]; both: boolean } | null;
    compile(value: unknown): ((date: Date) => boolean) | null;
  };
}
export {};
