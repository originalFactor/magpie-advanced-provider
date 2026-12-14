import { anyRouterAccount } from "../../lib/anyrouter.js";
import { definePreset } from "../../lib/checkin/sdk.js";

export default definePreset({
  run: ctx => anyRouterAccount({ cred: ctx.credential, http1Only: ctx.http1Only }, "checkin", ctx.signal),
});
