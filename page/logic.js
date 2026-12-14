"use strict";
(() => {
    const ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
    const MAX_PROVIDERS = 64;
    const PROTOCOLS = ["responses", "chat", "anthropic"];
    const PRESETS = new Map(globalThis.CheckinPresets.map((preset) => [preset.id, preset]));
    // 生成器保证恰有一个默认预设；已配置的未知 ID 仍须报错。
    const defaultPreset = globalThis.CheckinPresets.find((preset) => preset.default).id;
    const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
    const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
    // 与 provider-plugin.js 的 mergeConfig 相同：对象递归合并，数组整项替换。
    function mergeConfig(target, source) {
        for (const [key, value] of Object.entries(source)) {
            if (isObj(value) && isObj(target[key]))
                target[key] = mergeConfig({ ...target[key] }, value);
            else
                target[key] = clone(value);
        }
        return target;
    }
    function getPath(obj, path) {
        let cur = obj;
        for (const key of path) {
            if (!isObj(cur))
                return undefined;
            cur = cur[key];
        }
        return cur;
    }
    // value 为 undefined 时删除该字段，并清理因此变空的父对象（不含根）。
    function setPath(obj, path, value) {
        const parents = [obj];
        for (let i = 0; i < path.length - 1; i++) {
            const key = path[i];
            if (!isObj(parents[i][key])) {
                if (value === undefined)
                    return;
                parents[i][key] = {};
            }
            parents.push(parents[i][key]);
        }
        const last = path[path.length - 1];
        if (value === undefined)
            delete parents[parents.length - 1][last];
        else
            parents[parents.length - 1][last] = value;
        for (let i = parents.length - 1; i > 0; i--) {
            if (Object.keys(parents[i]).length)
                break;
            delete parents[i - 1][path[i - 1]];
        }
    }
    // 保持键顺序地重命名对象键。
    function renameKey(obj, from, to) {
        const entries = Object.entries(obj);
        for (const key of Object.keys(obj))
            delete obj[key];
        for (const [key, value] of entries)
            obj[key === from ? to : key] = value;
    }
    const asList = (value) => (value === undefined ? [] : Array.isArray(value) ? value : [value]);
    function checkBase(value) {
        let url;
        try {
            url = new URL(value.trim());
        }
        catch {
            return "必须是完整的 HTTP(S) API 根地址";
        }
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
            return "不能含凭据、查询参数或片段";
        if (/\/(responses|chat\/completions|messages)\/?$/.test(url.pathname))
            return "请填写 API 根地址（如 /v1），不要带 /responses 等后缀";
        return null;
    }
    const BOOLEANS = ["http1Only", "rejectUnauthorized", "diagnostics", "compactionNotice", "enablePack", "enableAlphaSearch", "enableSearch", "enableWebSocket"];
    const BALANCE_STYLES = ["openai", "sub2api", "newapi", "anyrouter", "none"];
    const BALANCE_ERROR = `必须是 ${BALANCE_STYLES.join("、")} 或布尔值`;
    const TEXTS = ["stateDir", "name", "icon"];
    function stringListError(value) {
        const list = asList(value);
        if (!list.length || list.some((entry) => typeof entry !== "string" || !entry.trim()))
            return "必须是非空字符串或非空字符串数组";
        return null;
    }
    function balanceKeyError(value) {
        if (typeof value === "string" && !value.trim())
            return null;
        if (typeof value !== "string")
            return "必须是字符串；NewAPI 凭据请使用包含 key 和可选 user_id 的 JSON 对象字符串";
        if (!value.trimStart().startsWith("{"))
            return null;
        let entry;
        try {
            entry = JSON.parse(value);
        }
        catch {
            return "JSON 格式错误，请填写包含 key 和可选 user_id 的 JSON 对象字符串";
        }
        if (!isObj(entry) || typeof entry.key !== "string" || !entry.key.trim())
            return "JSON 对象必须包含非空字符串 key";
        const id = entry.user_id;
        if (Object.hasOwn(entry, "user_id") && !(typeof id === "number" && Number.isSafeInteger(id) && id > 0)
            && !(typeof id === "string" && /^\d+$/.test(id.trim()) && Number.isSafeInteger(Number(id.trim())) && Number(id.trim()) > 0)) {
            return "balance_key.user_id 必须是正安全整数或相应的数字字符串";
        }
        return null;
    }
    function accountKeyError(value) {
        if (typeof value === "string")
            return value.trim() ? null : "密钥不能为空";
        if (!isObj(value))
            return "必须是密钥字符串、密钥对象或密钥池对象";
        if (Object.hasOwn(value, "keys")) {
            if (!Array.isArray(value.keys) || !value.keys.length)
                return "keys 必须是非空数组";
            for (const [index, entry] of value.keys.entries()) {
                const bad = typeof entry === "string" ? (!entry.trim() ? "密钥不能为空" : null)
                    : !isObj(entry) || typeof entry.key !== "string" || !entry.key.trim() ? "必须是密钥字符串或包含 key 的对象"
                        : entry.cred !== undefined && typeof entry.cred !== "string" ? "cred 必须是字符串"
                            : entry.balance_key !== undefined ? balanceKeyError(entry.balance_key) : null;
                if (bad)
                    return `keys[${index}] ${bad}`;
            }
            if (value.id !== undefined && (typeof value.id !== "string" || !ID_RE.test(value.id)))
                return "id 必须是有效账号 ID";
            if (value.name !== undefined && (typeof value.name !== "string" || !value.name.trim()))
                return "name 必须是非空字符串";
            if (value.cred !== undefined && typeof value.cred !== "string")
                return "cred 必须是字符串";
            if (value.balance_key !== undefined) {
                const bad = balanceKeyError(value.balance_key);
                if (bad)
                    return `balance_key ${bad}`;
            }
            return null;
        }
        if (typeof value.key !== "string" || !value.key.trim())
            return "key 必须是非空字符串";
        if (value.id !== undefined && (typeof value.id !== "string" || !ID_RE.test(value.id)))
            return "id 必须是有效 key ID";
        if (value.name !== undefined && (typeof value.name !== "string" || !value.name.trim()))
            return "name 必须是非空字符串";
        if (value.cred !== undefined && typeof value.cred !== "string")
            return "cred 必须是字符串";
        if (value.balance_key !== undefined) {
            const bad = balanceKeyError(value.balance_key);
            if (bad)
                return `balance_key ${bad}`;
        }
        return null;
    }
    // 签到只做结构校验，不编译、执行代码或导入模块。合并前的图层允许省略继承字段。
    function checkinProblems(checkin, partial = false) {
        const errors = [];
        const add = (field, message) => errors.push({ field, message });
        if (checkin === undefined || checkin === false)
            return errors;
        if (!isObj(checkin)) {
            add("checkin", "必须是 false 或签到配置对象");
            return errors;
        }
        if ((!partial || checkin.type !== undefined) && !["preset", "module", "code", "upload"].includes(checkin.type))
            add("checkin.type", "必须是 preset、module、code 或 upload");
        if (Object.hasOwn(checkin, "credential") && (typeof checkin.credential !== "string" || !checkin.credential.trim()))
            add("checkin.credential", "旧版签到凭据必须是非空字符串");
        if (Object.hasOwn(checkin, "credentials") && (!Array.isArray(checkin.credentials) || !checkin.credentials.length
            || checkin.credentials.some((value) => typeof value !== "string" || !value.trim())))
            add("checkin.credentials", "旧版签到凭据必须是非空字符串数组");
        if (checkin.refreshToken !== undefined && typeof checkin.refreshToken !== "string")
            add("checkin.refreshToken", "必须是字符串");
        if (checkin.type === "preset") {
            if ((!partial || checkin.preset !== undefined) && !PRESETS.has(checkin.preset)) {
                const ids = Array.from(PRESETS.keys());
                const last = ids.pop();
                add("checkin.preset", `必须是 ${ids.length ? `${ids.join("、")} 或 ` : ""}${last}`);
            }
        }
        else if (!partial || ["module", "code", "upload"].includes(checkin.type)) {
            if ((!partial || checkin.source !== undefined) && (typeof checkin.source !== "string" || !checkin.source.trim()))
                add("checkin.source", "必须是非空字符串");
            else if (checkin.type === "module" && typeof checkin.source === "string"
                && /^[a-z][a-z0-9+.-]*:/i.test(checkin.source.trim()) && !/^[a-z]:[\\/]/i.test(checkin.source.trim()))
                add("checkin.source", "必须是本地模块路径，不能是 URL");
        }
        if (checkin.timeoutMs !== undefined && (!Number.isSafeInteger(checkin.timeoutMs) || checkin.timeoutMs < 100))
            add("checkin.timeoutMs", "必须是至少 100 的整数");
        return errors;
    }
    function checkinForMode(checkin, mode) {
        if (mode === "")
            return undefined;
        if (mode === "disabled")
            return false;
        if (!["preset", "custom", "module", "code", "upload"].includes(mode))
            throw new Error("未知签到方式");
        const { credential: _credential, credentials: _credentials, ...previous } = isObj(checkin) ? clone(checkin) : {};
        if (mode === "preset")
            return { ...previous, type: "preset", preset: previous.preset ?? defaultPreset };
        const type = mode === "custom" ? (["code", "upload"].includes(previous.type) ? previous.type : "code") : mode;
        return { ...previous, type, source: previous.type === "module" && type !== "module" ? "" : previous.source ?? "" };
    }
    // 手动声明的模型元数据。服务端只要求每项是对象；这里额外检查类型，避免写入会被宿主误读的值。
    function modelProblems(model) {
        const out = [];
        const nonNeg = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
        if (model.id !== undefined && (typeof model.id !== "string" || !model.id.trim()))
            out.push("id 必须是非空字符串");
        if (model.name !== undefined && (typeof model.name !== "string" || !model.name.trim()))
            out.push("name 必须是非空字符串");
        if (model.keys !== undefined && !(typeof model.keys === "string" && ID_RE.test(model.keys))
            && !(Array.isArray(model.keys) && model.keys.length && model.keys.every((value) => typeof value === "string" && ID_RE.test(value))))
            out.push("keys 必须是 key ID 或非空 key ID 数组");
        if (Object.hasOwn(model, "keyPools") || Object.hasOwn(model, "keyPool"))
            out.push("模型级 keyPools 已移除，请在供应商 key 中配置账号池");
        for (const k of ["tool_call", "reasoning", "temperature", "attachment"])
            if (model[k] !== undefined && typeof model[k] !== "boolean")
                out.push(`${k} 必须是布尔值`);
        if (model.limit !== undefined) {
            if (!isObj(model.limit))
                out.push("limit 必须是对象");
            else
                for (const k of ["context", "output"])
                    if (model.limit[k] !== undefined && !(Number.isSafeInteger(model.limit[k]) && model.limit[k] >= 0))
                        out.push(`limit.${k} 必须是非负整数`);
        }
        if (model.cost !== undefined) {
            if (!isObj(model.cost))
                out.push("cost 必须是对象");
            else {
                for (const k of ["input", "output"])
                    if (model.cost[k] !== undefined && !nonNeg(model.cost[k]))
                        out.push(`cost.${k} 必须是非负数`);
                const cache = model.cost.cache;
                if (cache !== undefined) {
                    if (!isObj(cache))
                        out.push("cost.cache 必须是对象");
                    else
                        for (const k of ["read", "write"])
                            if (cache[k] !== undefined && !nonNeg(cache[k]))
                                out.push(`cost.cache.${k} 必须是非负数`);
                }
            }
        }
        if (model.modalities !== undefined) {
            if (!isObj(model.modalities))
                out.push("modalities 必须是对象");
            else
                for (const k of ["input", "output"]) {
                    const list = model.modalities[k];
                    if (list !== undefined && (!Array.isArray(list) || list.some((v) => typeof v !== "string" || !v.trim())))
                        out.push(`modalities.${k} 必须是字符串数组`);
                }
        }
        for (const k of ["variants", "options"])
            if (model[k] !== undefined && !isObj(model[k]))
                out.push(`${k} 必须是对象`);
        if (model.headers !== undefined && (!isObj(model.headers) || Object.values(model.headers).some((v) => typeof v !== "string")))
            out.push("headers 必须是名称到字符串值的对象");
        return out;
    }
    // ---------- pi catalog（与 lib/model-metadata.js 保持同样的匹配和映射） ----------
    const CATALOG_URL = "https://pi.dev/api/models";
    const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
    const NATIVE_PROVIDERS = ["openai", "anthropic", "google", "deepseek", "xai", "mistral", "moonshotai", "minimax", "zai"];
    function hostOf(url) {
        if (url === undefined)
            return undefined;
        try {
            return new URL(url).host;
        }
        catch {
            return undefined;
        }
    }
    function catalogEntry(models, id) {
        if (!models || typeof models !== "object" || !Object.hasOwn(models, id))
            return;
        const model = models[id];
        if (!model || typeof model !== "object" || Array.isArray(model) || (model.type && model.type !== "chat"))
            return;
        if (model.input !== undefined && (!Array.isArray(model.input) || model.input.some((kind) => typeof kind !== "string")))
            return;
        return model;
    }
    // id 可以是 "模型 ID"，也可以是 "catalog 供应商/模型 ID"。config 提供 id 与 baseURL 用于同源优先。
    function findCatalogModel(catalog, id, config = {}) {
        const baseHosts = asList(config.baseURL).map(hostOf).filter(Boolean);
        const slash = id.indexOf("/");
        const namespace = slash < 0 ? "" : id.slice(0, slash);
        if (Object.hasOwn(catalog, namespace)) {
            const entry = catalogEntry(catalog[namespace], id.slice(slash + 1));
            if (entry)
                return entry;
        }
        const candidates = [];
        for (const [provider, models] of Object.entries(catalog)) {
            const model = catalogEntry(models, id);
            if (!model)
                continue;
            const native = NATIVE_PROVIDERS.indexOf(provider);
            const score = baseHosts.includes(hostOf(model.baseUrl)) ? -3 : provider === config.id ? -2
                : native >= 0 ? native : NATIVE_PROVIDERS.length;
            candidates.push({ model, provider, score });
        }
        candidates.sort((a, b) => a.score - b.score || a.provider.localeCompare(b.provider));
        return candidates[0]?.model;
    }
    function catalogMetadata(source, fallbackName) {
        const variants = source.reasoning ? Object.fromEntries(LEVELS.filter((level) => {
            const mapped = source.thinkingLevelMap?.[level];
            return mapped !== null && (!["xhigh", "max"].includes(level) || mapped !== undefined);
        }).map((level) => [level, {}])) : {};
        return { name: source.name ?? fallbackName, reasoning: source.reasoning === true,
            temperature: source.compat?.supportsTemperature ?? true,
            attachment: (source.input ?? []).some((kind) => kind !== "text"),
            modalities: { input: clone(source.input ?? ["text"]), output: ["text"] },
            cost: { input: source.cost?.input ?? 0, output: source.cost?.output ?? 0,
                cache: { read: source.cost?.cacheRead ?? 0, write: source.cost?.cacheWrite ?? 0 } },
            limit: { context: source.contextWindow ?? 0, output: source.maxTokens ?? 0 }, variants };
    }
    // 把 catalog 元数据并入手动声明的模型。默认只补空缺；overwrite 为 true 时覆盖已填写的值。
    // variants 只增补缺失档位（覆盖时去掉 catalog 没有的档位），已有档位的内容保留。返回写入的字段数。
    function fillModel(model, meta, overwrite = false) {
        let count = 0;
        const put = (path, value) => {
            if (getPath(model, path) !== undefined && !overwrite)
                return;
            if (JSON.stringify(getPath(model, path)) === JSON.stringify(value))
                return;
            setPath(model, path, clone(value));
            count++;
        };
        put(["name"], meta.name);
        for (const k of ["reasoning", "temperature", "attachment"])
            put([k], meta[k]);
        put(["modalities", "input"], meta.modalities.input);
        put(["modalities", "output"], meta.modalities.output);
        put(["cost", "input"], meta.cost.input);
        put(["cost", "output"], meta.cost.output);
        put(["cost", "cache", "read"], meta.cost.cache.read);
        put(["cost", "cache", "write"], meta.cost.cache.write);
        put(["limit", "context"], meta.limit.context);
        put(["limit", "output"], meta.limit.output);
        const levels = Object.keys(meta.variants), current = isObj(model.variants) ? model.variants : {};
        const next = {};
        for (const level of levels)
            next[level] = current[level] ?? {};
        if (!overwrite)
            for (const [level, value] of Object.entries(current))
                next[level] ??= value;
        if (Object.keys(next).length && JSON.stringify(Object.keys(next).sort()) !== JSON.stringify(Object.keys(current).sort())) {
            model.variants = next;
            count++;
        }
        else if (overwrite && !Object.keys(next).length && Object.keys(current).length) {
            delete model.variants;
            count++;
        }
        return count;
    }
    // 校验单层（global / 模板 / 供应商）中已填写字段的类型与范围。
    function validateLayer(cfg, { partialCheckin = false } = {}) {
        const errors = checkinProblems(cfg.checkin, partialCheckin);
        const add = (field, message) => errors.push({ field, message });
        const int = (field, value, { min = 0, max = Infinity, zero = true } = {}) => {
            if (value === undefined)
                return;
            const ok = typeof value === "number" && Number.isSafeInteger(value) && value <= max && (value === 0 ? zero : value >= min);
            if (!ok)
                add(field, max === Infinity ? `必须是${zero ? " 0（不限）或" : ""}至少 ${min} 的整数` : `必须是 ${min}–${max} 的整数`);
        };
        const ratio = (field, value) => {
            if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1))
                add(field, "必须大于 0 且不大于 1");
        };
        const text = (field, value) => {
            if (value !== undefined && (typeof value !== "string" || !value.trim()))
                add(field, "必须是非空字符串");
        };
        if (cfg.enabled !== undefined && typeof cfg.enabled !== "boolean")
            add("enabled", "必须是布尔值");
        for (const field of BOOLEANS)
            if (cfg[field] !== undefined && typeof cfg[field] !== "boolean")
                add(field, "必须是布尔值");
        if (cfg.balance !== undefined && typeof cfg.balance !== "boolean" && !BALANCE_STYLES.includes(cfg.balance))
            add("balance", BALANCE_ERROR);
        for (const field of TEXTS)
            text(field, cfg[field]);
        if (cfg.protocol !== undefined && !PROTOCOLS.includes(cfg.protocol))
            add("protocol", "必须是 responses、chat 或 anthropic");
        int("maxMessages", cfg.maxMessages, { min: 0, max: 100000 });
        int("maxRequests", cfg.maxRequests, { min: 0, max: 100000 });
        int("diagnosticsRetentionHours", cfg.diagnosticsRetentionHours, { min: 1, max: 8760, zero: false });
        int("timeoutMs", cfg.timeoutMs, { min: 100 });
        ratio("compactionTargetRatio", cfg.compactionTargetRatio);
        ratio("maxRetainedRatio", cfg.maxRetainedRatio);
        if (cfg.contextWindowPrompt !== undefined && typeof cfg.contextWindowPrompt !== "boolean"
            && (typeof cfg.contextWindowPrompt !== "string" || !cfg.contextWindowPrompt.trim()))
            add("contextWindowPrompt", "必须是布尔值或非空字符串");
        if (cfg.headers !== undefined) {
            if (!isObj(cfg.headers) || Object.values(cfg.headers).some((v) => typeof v !== "string"))
                add("headers", "必须是名称到字符串值的对象");
            else if (Object.keys(cfg.headers).some((name) => /^(authorization|x-api-key|api-key)$/i.test(name)))
                add("headers", "不要在 headers 中放认证信息，请使用 key");
        }
        if (cfg.responses !== undefined) {
            if (!isObj(cfg.responses))
                add("responses", "必须是对象");
            else {
                if (cfg.responses.enabled !== undefined && typeof cfg.responses.enabled !== "boolean")
                    add("responses.enabled", "必须是布尔值");
                for (const field of ["timeoutMs", "maxInputChars"]) {
                    const value = cfg.responses[field];
                    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
                        add(`responses.${field}`, "必须是 0（不限）或正整数");
                }
            }
        }
        if (cfg.summary !== undefined) {
            const s = cfg.summary;
            if (!isObj(s))
                add("summary", "必须是对象");
            else {
                if (s.enabled !== undefined && typeof s.enabled !== "boolean")
                    add("summary.enabled", "必须是布尔值");
                if (s.provider !== undefined && (typeof s.provider !== "string" || !ID_RE.test(s.provider)))
                    add("summary.provider", "必须是有效的供应商 ID");
                text("summary.model", s.model);
                text("summary.prompt", s.prompt);
                int("summary.timeoutMs", s.timeoutMs, { min: 100 });
                int("summary.maxTokens", s.maxTokens, { min: 1 });
                int("summary.maxInputChars", s.maxInputChars, { min: 1 });
            }
        }
        if (cfg.baseURL !== undefined) {
            const bad = stringListError(cfg.baseURL);
            if (bad)
                add("baseURL", bad);
            else
                for (const url of asList(cfg.baseURL)) {
                    const message = checkBase(url);
                    if (message) {
                        add("baseURL", `${url}：${message}`);
                        break;
                    }
                }
        }
        for (const field of ["key", "apiKey"])
            if (cfg[field] !== undefined) {
                const entries = Array.isArray(cfg[field]) ? cfg[field] : [cfg[field]];
                if (!entries.length)
                    add(field, "至少需要一个账号");
                else
                    for (const [index, value] of entries.entries()) {
                        const bad = accountKeyError(value);
                        if (bad) {
                            add(field, `${index + 1}：${bad}`);
                            break;
                        }
                    }
            }
        if (Object.hasOwn(cfg, "balance_key"))
            add("balance_key", "配置级 balance_key 已移除，请迁移到 key / apiKey 账号对象内，与 key / keys 和 cred 同级；值必须是字符串");
        if (cfg.key !== undefined && cfg.apiKey !== undefined && JSON.stringify(cfg.key) !== JSON.stringify(cfg.apiKey))
            add("key", "key 与 apiKey 不一致");
        if (cfg.keyPools !== undefined)
            add("keyPools", "已移除，请将池配置迁移到 key 对象的 keys");
        if (cfg.models !== undefined) {
            const m = cfg.models;
            if (Array.isArray(m)) {
                if (!m.length || m.some((id) => typeof id !== "string" || !id.trim()))
                    add("models", "请填写模型 ID，不能有空项");
            }
            else if (isObj(m)) {
                if (!Object.keys(m).length)
                    add("models", "请至少填写一个模型");
                else
                    for (const [alias, model] of Object.entries(m)) {
                        if (!alias.trim()) {
                            add("models", "模型别名不能为空");
                            break;
                        }
                        if (!isObj(model)) {
                            add("models", `${alias}：必须是对象`);
                            break;
                        }
                        for (const message of modelProblems(model))
                            add("models", `${alias}：${message}`);
                    }
            }
            else
                add("models", "必须是模型 ID 数组或模型对象");
        }
        return errors;
    }
    const mergedFor = (options, config) => {
        const templates = isObj(options.templates) ? options.templates : {};
        const merged = mergeConfig({}, isObj(options.global) ? options.global : {});
        for (const name of asList(config.templates))
            if (isObj(templates[name]))
                mergeConfig(merged, templates[name]);
        const { templates: _t, ...own } = config;
        return mergeConfig(merged, own);
    };
    const hasLegacyCheckinCredentials = (options) => {
        const hasLegacy = (layer) => isObj(layer?.checkin)
            && (Object.hasOwn(layer.checkin, "credential") || Object.hasOwn(layer.checkin, "credentials"));
        return hasLegacy(options.global)
            || Object.values(isObj(options.templates) ? options.templates : {}).some(hasLegacy)
            || Object.values(isObj(options.providers) ? options.providers : {}).some(hasLegacy);
    };
    function migrateLegacyCheckinCredentials(options) {
        const migrated = clone(options);
        const providers = isObj(migrated.providers) ? migrated.providers : {};
        let accounts = 0;
        for (const [id, provider] of Object.entries(providers)) {
            if (!isObj(provider))
                continue;
            const effective = mergedFor(migrated, provider);
            const checkin = effective.checkin;
            if (!isObj(checkin) || (!Object.hasOwn(checkin, "credential") && !Object.hasOwn(checkin, "credentials")))
                continue;
            const legacy = Object.hasOwn(checkin, "credentials");
            const credentials = legacy
                ? Array.isArray(checkin.credentials) ? checkin.credentials.map((value) => typeof value === "string" ? value.trim() : value) : null
                : typeof checkin.credential === "string" ? [checkin.credential] : null;
            if (!Array.isArray(credentials) || !credentials.length
                || credentials.some((value) => typeof value !== "string" || (legacy && !value.trim()))) {
                throw new Error(`${id}.checkin.credential(s) 无法迁移：请提供有效的签到凭据`);
            }
            const source = effective.key ?? effective.apiKey;
            const entries = Array.isArray(source) ? source : source === undefined ? [] : [source];
            if (!entries.length)
                throw new Error(`${id}.checkin.credential(s) 无法迁移：请先配置 API key`);
            const needsMigration = entries.some((entry) => typeof entry === "string" || !isObj(entry) || entry.cred === undefined);
            if (needsMigration && credentials.length > 1 && credentials.length !== entries.length) {
                throw new Error(`${id}.checkin.credentials 数量必须为 1 或与 API key 账号数量一致，才能迁移`);
            }
            const mapped = entries.map((entry, index) => {
                const cred = credentials.length === 1 ? credentials[0] : credentials[index];
                if (typeof entry === "string")
                    return { key: entry, cred };
                if (!isObj(entry))
                    return entry;
                return entry.cred === undefined ? { ...entry, cred } : entry;
            });
            const key = Array.isArray(source) ? mapped : mapped[0];
            provider.key = clone(key);
            if (effective.apiKey !== undefined)
                provider.apiKey = clone(key);
            accounts += entries.length;
        }
        if (!accounts)
            throw new Error("没有找到可迁移的供应商账号");
        const stripLegacy = (layer) => {
            if (!isObj(layer?.checkin))
                return;
            delete layer.checkin.credential;
            delete layer.checkin.credentials;
        };
        stripLegacy(migrated.global);
        for (const layer of Object.values(isObj(migrated.templates) ? migrated.templates : {}))
            stripLegacy(layer);
        for (const layer of Object.values(providers))
            stripLegacy(layer);
        return { options: migrated, accounts };
    }
    // 返回 [{ scope, field, message }]；scope 为 global、template:<名称> 或 provider:<ID>。
    function validateAll(options) {
        const errors = [];
        const add = (scope, field, message) => errors.push({ scope, field, message });
        const layer = (scope, cfg) => { for (const e of validateLayer(cfg, { partialCheckin: true }))
            add(scope, e.field, e.message); };
        if (Object.hasOwn(options, "provider"))
            add("root", "provider", "顶层 provider 已移除，请改用 providers");
        if (options.global !== undefined) {
            if (!isObj(options.global))
                add("global", "", "global 必须是配置对象");
            else
                layer("global", options.global);
        }
        const templates = options.templates ?? {};
        if (!isObj(templates))
            add("root", "templates", "templates 必须是对象");
        else
            for (const [name, template] of Object.entries(templates)) {
                if (!name.trim())
                    add(`template:${name}`, "name", "模板 ID 不能为空");
                if (!isObj(template))
                    add(`template:${name}`, "", "模板必须是配置对象");
                else
                    layer(`template:${name}`, template);
            }
        if (options.providers === undefined)
            return errors;
        if (!isObj(options.providers)) {
            add("root", "providers", "providers 必须是对象");
            return errors;
        }
        const entries = Object.entries(options.providers);
        if (entries.length > MAX_PROVIDERS)
            add("root", "providers", `最多支持 ${MAX_PROVIDERS} 个供应商`);
        const merged = {};
        for (const [id, config] of entries) {
            const scope = `provider:${id}`;
            if (!isObj(config)) {
                add(scope, "", "供应商必须是配置对象");
                continue;
            }
            if (!ID_RE.test(id))
                add(scope, "id", "ID 只能用小写字母、数字、_ 或 -，且以字母或数字开头");
            const refs = config.templates ?? [];
            if (!Array.isArray(refs) || refs.some((name) => typeof name !== "string" || !isObj(templates) || !Object.hasOwn(templates, name))) {
                add(scope, "templates", "必须引用已定义的模板");
                continue;
            }
            merged[id] = mergedFor(options, config);
            if (config.enabled === false) {
                if (Object.hasOwn(config, "balance_key"))
                    add(scope, "balance_key", "配置级 balance_key 已移除，请迁移到 key / apiKey 账号对象内，与 key / keys 和 cred 同级；值必须是字符串");
                continue;
            }
            layer(scope, config);
        }
        const hasLayerError = (scope, field) => errors.some((e) => e.scope === scope && (e.field === field || e.field.startsWith(`${field}.`)));
        for (const [id, config] of entries) {
            if (!isObj(config) || config.enabled === false || !merged[id])
                continue;
            const scope = `provider:${id}`, cfg = merged[id];
            // 必填项及依赖 type 的路径规则必须在递归合并后检查。
            for (const e of checkinProblems(cfg.checkin))
                if (!errors.some((error) => error.scope === scope && error.field === e.field))
                    add(scope, e.field, e.message);
            const preset = cfg.checkin?.type === "preset" ? cfg.checkin.preset : undefined;
            if (cfg.balance === "anyrouter" || preset === "anyrouter") {
                const first = asList(cfg.baseURL)[0];
                if (typeof first === "string" && !checkBase(first)) {
                    const url = new URL(first);
                    if (url.origin !== "https://anyrouter.top" || !["", "/v1"].includes(url.pathname.replace(/\/+$/, "")))
                        add(scope, "baseURL", "AnyRouter 的首个 Base URL 必须是 https://anyrouter.top/v1");
                }
                if (preset && preset !== "anyrouter")
                    add(scope, "checkin.preset", "AnyRouter 余额不能与其他站点的签到预设共用 cred");
                const accounts = asList(cfg.key ?? cfg.apiKey);
                const legacy = asList(cfg.checkin?.credentials ?? cfg.checkin?.credential);
                if (accounts.some((entry, index) => {
                    const cred = entry?.cred ?? (typeof entry === "string" ? cfg.cred : undefined) ?? legacy[legacy.length === 1 ? 0 : index];
                    if (cred === undefined || (typeof cred === "string" && !cred.trim()))
                        return false;
                    try {
                        const { username, secret } = JSON.parse(cred);
                        return typeof username !== "string" || typeof secret !== "string" || !username.trim() || !secret
                            || username.length > 512 || secret.length > 16 * 1024 || new TextEncoder().encode(cred).length > 32 * 1024
                            || /[\x00-\x1f\x7f]/.test(username) || /[\x00-\x1f\x7f]/.test(secret);
                    }
                    catch {
                        return true;
                    }
                }))
                    add(scope, "key", "AnyRouter 的 cred 必须包含用户名和登录口令");
            }
            if (cfg.baseURL === undefined && !hasLayerError(scope, "baseURL"))
                add(scope, "baseURL", "请填写 Base URL");
            if (cfg.key === undefined && cfg.apiKey === undefined)
                add(scope, "key", "请填写密钥或密钥账号列表");
            const protocol = cfg.protocol ?? "responses";
            if (PROTOCOLS.includes(protocol)) {
                if (cfg.enableAlphaSearch === true && protocol !== "responses")
                    add(scope, "enableAlphaSearch", "仅支持 responses 上游");
                if (cfg.enableWebSocket === true && protocol !== "responses")
                    add(scope, "enableWebSocket", "仅支持 responses 上游");
                if (cfg.enableSearch === true && !["responses", "anthropic"].includes(protocol))
                    add(scope, "enableSearch", "仅支持 responses 和 anthropic 上游");
            }
            const summary = cfg.summary;
            if (isObj(summary) && typeof summary.provider === "string" && summary.provider !== id && ID_RE.test(summary.provider) && !hasLayerError(scope, "summary")) {
                const target = options.providers[summary.provider];
                if (!isObj(target) || target.enabled === false)
                    add(scope, "summary.provider", `供应商 ${summary.provider} 不存在或已禁用`);
                else if (merged[summary.provider]?.models === undefined && summary.model === undefined)
                    add(scope, "summary.model", "目标供应商未配置模型，请填写摘要模型");
            }
        }
        return errors;
    }
    globalThis.AutocompactLogic = { ID_RE, MAX_PROVIDERS, PROTOCOLS, PRESETS, CATALOG_URL, LEVELS, isObj, clone, mergeConfig, mergedFor, getPath, setPath, renameKey, asList,
        hasLegacyCheckinCredentials, migrateLegacyCheckinCredentials, checkinForMode, modelProblems, findCatalogModel, catalogMetadata, fillModel, validateLayer, validateAll };
})();
