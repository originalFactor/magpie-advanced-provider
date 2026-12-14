import { providerStateDir, type ProviderConfig } from "../provider-config.js";
import type { FetchImpl } from "../types.js";
import type { CheckinPreset } from "./sdk.js";
import { withCheckinSession } from "./session.js";
import type { CheckinContext } from "./types.js";

export function executePreset(preset: CheckinPreset, config: ProviderConfig, context: CheckinContext,
  secrets: string[], fetchManualRedirect: FetchImpl) {
  return preset.run({
    ...context,
    get stateDir() { return providerStateDir(config); },
    fetchManualRedirect,
    redact(value) { secrets.push(value); },
    withSession: run => withCheckinSession(config, context, secrets, run),
  });
}
