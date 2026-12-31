import { providerBalanceCredentials, providerStateDir, type ProviderConfig } from "../provider-config.ts";
import type { CheckinPreset } from "./sdk.ts";
import { withCheckinSession } from "./session.ts";
import type { CheckinContext } from "./types.ts";

export function executePreset(preset: CheckinPreset, config: ProviderConfig, context: CheckinContext, secrets: string[]) {
  return preset.run({
    ...context,
    targetBalance: config.checkin && config.checkin.type === "preset" ? config.checkin.targetBalance : undefined,
    get balanceCredentials() {
      return providerBalanceCredentials(config, context.id, { explicitOnly: true }).map(({ key, user_id }) => {
        secrets.push(key);
        return { key, userId: user_id };
      });
    },
    get credential() { return context.credential; },
    http1Only: config.http1Only,
    get stateDir() { return providerStateDir(config); },
    redact(value) { secrets.push(value); },
    withSession: (run, refreshCredential) => withCheckinSession(config, context, secrets, run, refreshCredential),
  });
}
