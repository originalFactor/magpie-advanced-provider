import type { FetchImpl, JsonObject } from "../types.js";
import type { CheckinContext, CheckinResult, PanelCheckin } from "./types.js";

export type { JsonObject } from "../types.js";
export type { CheckinContext, CheckinResult, CheckinSession } from "./types.js";

export interface PresetContext extends CheckinContext {
  readonly stateDir: string;
  readonly http1Only?: boolean;
  fetchManualRedirect: FetchImpl;
  redact(value: string): void;
  withSession(run: PanelCheckin): Promise<CheckinResult>;
}

export interface CheckinPreset {
  run(ctx: PresetContext): Promise<CheckinResult>;
}

export function definePreset(preset: CheckinPreset): CheckinPreset {
  return preset;
}

export function definePanelPreset(run: PanelCheckin): CheckinPreset {
  return definePreset({ run: ctx => ctx.withSession(run) });
}

export type PanelResponse = { status: number; message: string; reason: string } & (
  | { ok: true; data: JsonObject }
  | { ok: false; data?: JsonObject }
);

export function panelResponse(status: number, ok: boolean, data: JsonObject | undefined, message: string, reason = ""): PanelResponse {
  return ok && data !== undefined ? { status, ok: true, data, message, reason }
    : { status, ok: false, data, message, reason };
}
