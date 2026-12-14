import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { accountHeaders, protocolOf, providerBaseURLs, providerCredentials } from "./provider-config.js";
import { executePreset } from "./checkin/executor.js";
import { presetLoaders } from "./checkin/registry.generated.js";
const PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));
const AsyncFunction = Object.getPrototypeOf(async function () { }).constructor;
const OUTCOMES = ["claimed", "done", "ineligible", "inactive", "captcha", "failed"];
const failed = (message) => ({ outcome: "failed", message });
let uploadSequence = 0;
function checkinResult(value, secrets) {
    const result = value;
    if (!result || typeof result !== "object" || !OUTCOMES.includes(result.outcome))
        return failed("签到代码未返回有效的 outcome");
    const output = { outcome: result.outcome };
    // Only forward the documented host fields, never arbitrary script data.
    if (typeof result.message === "string") {
        output.message = [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length)
            .reduce((message, secret) => message.split(secret).join("[REDACTED]"), result.message).slice(0, 2000);
    }
    for (const field of ["credit", "streak"])
        if (typeof result[field] === "number" && Number.isFinite(result[field]) && result[field] >= 0)
            output[field] = result[field];
    const until = typeof result.until === "number" ? result.until : typeof result.until === "string" ? Date.parse(result.until) : NaN;
    if (Number.isFinite(until) && until > 0 && until <= 8640000000000000)
        output.until = new Date(until).toISOString();
    return output;
}
// Trusted administrator code, not a sandbox. No import, compilation, network or
// user code runs until Magpie actually calls auth.checkin.
export function createProviderCheckin(config) {
    const checkin = config.checkin;
    let handler, pending, uploadURL;
    const load = async () => {
        if (handler)
            return handler;
        if (checkin.type === "preset")
            handler = (await presetLoaders[checkin.preset]()).default;
        else if (checkin.type === "code")
            handler = new AsyncFunction("ctx", `"use strict";\n${checkin.source}`);
        else {
            // A unique URL keeps module-level state private to this provider instance;
            // reuse it on later calls so the native import cache still applies.
            const specifier = checkin.type === "upload"
                ? uploadURL ??= `data:text/javascript;base64,${Buffer.from(checkin.source, "utf8").toString("base64")}#checkin-${++uploadSequence}`
                : pathToFileURL(resolve(PACKAGE_ROOT, checkin.source.trim())).href;
            // The administrator supplies the module path or uploaded source at runtime.
            const module = await import(specifier);
            if (typeof module.default !== "function")
                throw new Error("Missing default checkin function");
            handler = module.default;
        }
        return handler;
    };
    const run = async (provider) => {
        const controller = new AbortController();
        let timer;
        try {
            const baseURLs = providerBaseURLs(config), keys = providerCredentials(config, config.id), protocol = protocolOf(config);
            const headers = accountHeaders(config.headers ?? {}, keys[0], protocol);
            const credential = typeof config.cred === "string" ? config.cred : "";
            const refreshToken = checkin.refreshToken ?? "";
            const secrets = [...keys, ...Object.values(config.headers ?? {}), credential, credential.trim(), credential.trim().replace(/^Bearer\s+/i, ""), refreshToken, refreshToken.trim()];
            const deadline = new Promise((_, reject) => {
                timer = setTimeout(() => { controller.abort(); reject(new Error("Checkin timed out")); }, checkin.timeoutMs ?? 15000);
            });
            const execute = async () => {
                const action = await load();
                controller.signal.throwIfAborted();
                const request = (input, init, manualRedirect = false) => {
                    const target = input instanceof Request ? input : new URL(String(input), baseURLs[0]);
                    const req = new Request(target, init);
                    return fetch(req, { signal: AbortSignal.any([controller.signal, req.signal]), redirect: manualRedirect ? "manual" : "error",
                        ...(config.http1Only === true ? { protocol: "http1.1" } : {}),
                        ...(config.rejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
                    });
                };
                const context = { id: config.id, baseURL: baseURLs[0].replace(/\/$/, ""), baseURLs, protocol,
                    key: keys[0], keys, credential, refreshToken, headers, provider: provider === undefined ? undefined : structuredClone(provider),
                    signal: controller.signal, fetch: (input, init) => request(input, init) };
                const result = typeof action === "function" ? await action(context)
                    : await executePreset(action, config, context, secrets, (input, init) => request(input, init, true));
                return checkinResult(result, secrets);
            };
            return await Promise.race([deadline, execute()]);
        }
        catch {
            return failed(controller.signal.aborted ? "签到超时，请检查签到代码或上游服务" : "签到执行失败，请检查签到代码或上游服务");
        }
        finally {
            clearTimeout(timer);
            controller.abort();
        }
    };
    return (_getAuth, provider) => {
        if (!pending)
            pending = run(provider).finally(() => { pending = undefined; });
        return pending;
    };
}
