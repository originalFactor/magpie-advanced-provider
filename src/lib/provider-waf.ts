import { ALIYUN_WAF_MAX_CHALLENGE_BYTES, applyAliyunWafParams, createPatchrightBrowserSolver, parseAliyunWafChallenge, solveAliyunWaf, type WafOptions, type WafState } from "wafer-ts";
import { createProxyResolver } from "./provider-proxy.ts";
import type { TransportFetch } from "./session-request.ts";
import { readText } from "./session-http.ts";
import { AsyncLocalStorage } from "node:async_hooks";

const solverFetch = new AsyncLocalStorage<TransportFetch>();
if (globalThis.Bun) {
  // wafer-ts uses global fetch for DOM auxiliary requests on Bun. Route only
  // calls inside a solver context through its owner's transport, so Bun also
  // applies explicit direct mode and the provider's NO_PROXY decision.
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
    const send = solverFetch.getStore();
    return send ? solverFetch.exit(() => Promise.resolve(send(input, init))) : nativeFetch(input, init);
  }, nativeFetch);
}

// Aliyun's DOM solver and the browser solver have their own network clients.
// Select the provider proxy explicitly for those auxiliary requests as well.
export function providerWafOptions(send: TransportFetch, state: WafState): WafOptions {
  const resolveProxy = send.resolveProxy ?? createProxyResolver();
  return {
    state,
    fetchImpl: send,
    solvers: [{
      id: "provider-aliyun-waf",
      challenges: ["aliyun-waf"],
      async solve(context) {
        let challenge = parseAliyunWafChallenge(context.response.body);
        if (!challenge) {
          const response = await context.request(context.url, { method: "GET" });
          challenge = parseAliyunWafChallenge(await readText(response.body, ALIYUN_WAF_MAX_CHALLENGE_BYTES));
        }
        if (!challenge) return { status: "unsolved", reason: "无法解析阿里云 WAF 验证页面" };
        const proxy = await resolveProxy(new URL(context.url));
        const solution = await solverFetch.run(send, () => solveAliyunWaf({ url: context.url, challenge, signal: context.signal, proxy: proxy?.href ?? null,
          responseCookies: Object.fromEntries(context.cookies.getCookies(context.url).map(cookie => [cookie.name, cookie.value])) }));
        const url = applyAliyunWafParams(context.url, solution).href;
        const body = challenge.kind === "captcha" && challenge.requestInfo.type?.toUpperCase() === "POST" && challenge.requestInfo.data
          ? Buffer.from(challenge.requestInfo.data, "base64").toString("utf8") : undefined;
        return { status: "solved",
          cookies: Object.entries(solution.cookies).map(([name, value]) => ({ url: context.url, setCookie: `${name}=${value}; Path=/` })),
          replay: { ...(url === context.url ? {} : { url }), ...(body === undefined ? {} : { body }) },
        };
      },
    }],
    browserSolver: {
      async solve(input) {
        const proxy = await resolveProxy(new URL(input.url));
        return createPatchrightBrowserSolver({ proxy: proxy?.href ?? "direct://" }).solve(input);
      },
    },
  };
}
