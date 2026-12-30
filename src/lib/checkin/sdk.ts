import type { JsonObject } from "../types.ts";
import type { CheckinContext, CheckinResult, PanelCheckin, RefreshCredential } from "./types.ts";

export type { JsonObject } from "../types.ts";
export type { CheckinContext, CheckinResult, CheckinSession } from "./types.ts";

export interface PresetContext extends CheckinContext {
  readonly stateDir: string;
  readonly targetBalance?: number;
  readonly balanceCredentials: readonly { key: string; userId?: string }[];
  readonly http1Only?: boolean;
  redact(value: string): void;
  withSession(run: PanelCheckin, refreshCredential?: RefreshCredential): Promise<CheckinResult>;
}

export interface CheckinPreset {
  run(ctx: PresetContext): Promise<CheckinResult>;
}

export function definePreset(preset: CheckinPreset): CheckinPreset {
  return preset;
}

export function definePanelPreset(run: PanelCheckin): CheckinPreset {
  return definePreset({ run: ctx => ctx.withSession(run, (credential, refreshToken) =>
    credential.trim() === refreshToken ? credential : refreshToken) });
}

export type PanelResponse = { status: number; message: string; reason: string } & (
  | { ok: true; data: JsonObject }
  | { ok: false; data?: JsonObject }
);

export function panelResponse(status: number, ok: boolean, data: JsonObject | undefined, message: string, reason = ""): PanelResponse {
  return ok && data !== undefined ? { status, ok: true, data, message, reason }
    : { status, ok: false, data, message, reason };
}

export { connectSub2ApiSession, openSub2ApiSession, panelRequest } from "./sub2api.ts";
export type { JsonValue, Sub2ApiCallSession, Sub2ApiOptions, Sub2ApiSession } from "./sub2api.ts";
export { newApiHeaders, newApiLogin, parseNewApiAccount } from "./newapi.ts";
export type { NewApiLoginFailure, NewApiLoginOptions, NewApiLoginResult, NewApiLoginSuccess } from "./newapi.ts";
export type { PanelReply } from "./panel-common.ts";
export { isObject } from "./panel-common.ts";
