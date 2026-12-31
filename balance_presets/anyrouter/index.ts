import { anyRouterHeaders } from "../../src/lib/anyrouter.ts";
import { newapiBalance } from "../../src/lib/balance/newapi.ts";
import { definePreset, UpstreamBalanceError } from "../../src/lib/balance/sdk.ts";

export default definePreset({
  async run(ctx) {
    const cache = "no-store";
    const headers = ctx.useWafer ? await anyRouterHeaders({ ...ctx.options, cache }, true, ctx.fetchImpl) : ctx.headers;
    if ("outcome" in headers) throw new UpstreamBalanceError(headers.message, headers.responseContent);
    return newapiBalance(ctx, headers, cache);
  },
});
