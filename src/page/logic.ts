// 配置页的纯逻辑：合并、路径读写与校验。校验规则与 lib/provider-config.ts、
// lib/provider-runtime.ts 保持一致；test/page-logic.test.ts 会交叉验证两者。
type PageScope = "defaultTemplate" | "settings" | "telegram" | "routes" | "root" | `template:${string}` | `provider:${string}`;
interface PageProblem { field: string; message: string }
interface PageError extends PageProblem { scope: PageScope }

interface PiCatalogModel {
  id?: string;
  type?: string;
  provider?: string;
  name?: string;
  baseUrl?: string;
  reasoning?: boolean;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  thinkingLevelMap?: Record<string, unknown>;
  compat?: { supportsTemperature?: boolean };
}
type PiCatalogData = Record<string, Record<string, PiCatalogModel>>;
declare var PiCatalog: { generatedAt: string; data: PiCatalogData } | undefined;

interface PiModelMetadata {
  name: string;
  reasoning: boolean;
  temperature: boolean;
  attachment: boolean;
  modalities: { input: string[]; output: string[] };
  cost: { input: number; output: number; cache: { read: number; write: number } };
  limit: { context: number; output: number };
  variants: Record<string, PageObject>;
}
interface BalanceSpec { fallbackToApiKey?: boolean; name: string; tag: string; summary: string; hint: string }
interface PageLogic {
  BALANCE_IDS: string[];
  BALANCE_SPECS: Record<string, BalanceSpec>;
  balanceChoice(value: unknown): string | undefined;
  mergedCheckin(inherited: unknown, own: unknown): PageObject | undefined;
  ID_RE: RegExp;
  DEFAULT_TAKEOVER_ID: string;
  MAX_PROVIDERS: number;
  PROTOCOLS: PageProtocol[];
  accountProtocols(entry: unknown, fallback?: PageProtocol): PageProtocol[];
  providerProtocols(config: PageObject, keys?: string | string[]): PageProtocol[];
  PRESETS: ReadonlyMap<string, PagePreset>;
  checkinCron: typeof AutocompactCheckinCron;
  CATALOG_URL: string;
  LEVELS: string[];
  isObj(value: unknown): value is PageObject;
  clone<T>(value: T): T;
  pruned(options: PageObject): PageObject;
  checkinAccount(config: PageObject, index: number): { keyId: string; eligible: boolean };
  mergeConfig(target: PageObject, source: PageObject): PageObject;
  mergedFor(options: PageObject, config: PageObject): PageObject;
  getPath(obj: PageObject, path: string[]): PageObject[string];
  setPath(obj: PageObject, path: string[], value: unknown): void;
  renameKey(obj: PageObject, from: string, to: string): void;
  asList<T>(value: T | T[] | undefined): T[];
  hasLegacyCheckinCredentials(options: PageObject): boolean;
  migrateLegacyCheckinCredentials(options: PageObject): { options: PageObject; accounts: number };
  checkinForMode(checkin: unknown, mode: ""): undefined;
  checkinForMode(checkin: unknown, mode: "disabled"): false;
  checkinForMode(checkin: unknown, mode: "preset" | "custom" | "module" | "code" | "upload"): PageObject;
  checkinForMode(checkin: unknown, mode: string): PageObject | false | undefined;
  modelProblems(model: PageObject): string[];
  findCatalogModel(catalog: PiCatalogData, id: string, config?: { id?: string; baseURL?: string | string[] }): PiCatalogModel | undefined;
  catalogMetadata(source: PiCatalogModel, fallbackName: string): PiModelMetadata;
  fillModel(model: PageObject, meta: PiModelMetadata, overwrite?: boolean): number;
  validateLayer(cfg: PageObject, options?: { partialCheckin?: boolean }): PageProblem[];
  validateAll(options: PageObject): PageError[];
  takeoverProblems(value: unknown, providers?: PageObject): PageProblem[];
  effectiveRouteOrder(order: unknown, providerIds: string[]): string[];
  takeoverDerived(options: PageObject, discovered?: Record<string, string[]>, targets?: Map<string, string>): Record<string, { providers: string[]; protocols: string[] }>;
}
declare var AutocompactLogic: PageLogic;

(() => {
  const ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
  const MAX_PROVIDERS = 64;
  const PROTOCOLS: PageProtocol[] = ["responses", "anthropic", "chat"];
  const catalog = globalThis.CheckinPresets ?? [];
  const PRESETS = new Map(catalog.map(preset => [preset.id, preset]));
  const defaultPreset = (catalog.find(preset => preset.default) ?? catalog[0])?.id;
  const isObj = (v: unknown): v is PageObject => v !== null && typeof v === "object" && !Array.isArray(v);
  const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

  function pruned(options: PageObject) {
    const copy = clone(options);
    delete copy.pagePort;
    const strip = (layer: unknown) => { if (isObj(layer)) delete layer.advancedAutoCheckin; };
    strip(copy.defaultTemplate);
    for (const layer of Object.values(isObj(copy.templates) ? copy.templates : {})) strip(layer);
    for (const layer of Object.values(isObj(copy.providers) ? copy.providers : {})) strip(layer);
    if (isObj(copy.defaultTemplate) && !Object.keys(copy.defaultTemplate).length) delete copy.defaultTemplate;
    return copy;
  }

  function checkinAccount(config: PageObject, index: number) {
    const entry = asList(config.key ?? config.apiKey)[index];
    const cred = typeof entry === "string" ? config.cred : isObj(entry) ? entry.cred : undefined;
    return { keyId: isObj(entry) && typeof entry.id === "string" ? entry.id : `key-${index + 1}`,
      eligible: entry !== undefined && config.enabled !== false && isObj(config.checkin)
        && checkinProblems(config.checkin).length === 0 && typeof cred === "string" && !!cred.trim() };
  }

  // 与 provider-plugin.js 的 mergeConfig 相同：对象递归合并，数组整项替换。
  function mergeConfig(target: PageObject, source: PageObject, root = true): PageObject {
    for (const [key, value] of Object.entries(source)) {
      if (root && key === "headers" && isObj(value)) {
        const headers = { ...target.headers };
        for (const [name, entry] of Object.entries(value)) headers[name.toLowerCase()] = entry;
        target.headers = headers;
        continue;
      }
      if (!(root && key === "balance") && isObj(value) && isObj(target[key])) target[key] = mergeConfig({ ...target[key] }, value, false);
      else target[key] = clone(value);
    }
    return target;
  }

  function getPath(obj: PageObject, path: string[]): PageObject[string] {
    let cur = obj;
    for (const key of path) { if (!isObj(cur)) return undefined; cur = cur[key]; }
    return cur;
  }

  // value 为 undefined 时删除该字段，并清理因此变空的父对象（不含根）。
  function setPath(obj: PageObject, path: string[], value: unknown) {
    const parents = [obj];
    for (let i = 0; i < path.length - 1; i++) {
      const key = path[i];
      if (!isObj(parents[i][key])) {
        if (value === undefined) return;
        parents[i][key] = {};
      }
      parents.push(parents[i][key]);
    }
    const last = path[path.length - 1];
    if (value === undefined) delete parents[parents.length - 1][last];
    else parents[parents.length - 1][last] = value;
    for (let i = parents.length - 1; i > 0; i--) {
      if (Object.keys(parents[i]).length) break;
      delete parents[i - 1][path[i - 1]];
    }
  }

  // 保持键顺序地重命名对象键。
  function renameKey(obj: PageObject, from: string, to: string) {
    const entries = Object.entries(obj);
    for (const key of Object.keys(obj)) delete obj[key];
    for (const [key, value] of entries) obj[key === from ? to : key] = value;
  }

  const asList = <T>(value: T | T[] | undefined): T[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

  function checkBase(value: string) {
    let url;
    try { url = new URL(value.trim()); } catch { return "必须是完整的 HTTP(S) API 根地址"; }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return "不能含凭据、查询参数或片段";
    if (/\/(responses|chat\/completions|messages)\/?$/.test(url.pathname)) return "请填写 API 根地址（如 /v1），不要带 /responses 等后缀";
    return null;
  }

  const checkinCron = globalThis.AutocompactCheckinCron;
  const BOOLEANS = ["balanceUseWafer", "useCodexHeaders", "useCodexTls", "stripSubagent", "http1Only", "rejectUnauthorized", "diagnostics", "compactionNotice", "sessionRotationNotice", "enablePack", "enableSearch", "enableWebSocket", "enableImageReadTool"];
  const balances = new Map((globalThis.BalancePresets ?? []).map(preset => [preset.id, preset]));
  const defaultBalance = [...balances.values()].find(preset => preset.default)?.id ?? "none";
  const BALANCE_IDS = [...balances.keys()];
  const BALANCE_STYLES = [...BALANCE_IDS, "none"];
  const BALANCE_ERROR = `必须是 ${BALANCE_STYLES.join("、")} 或布尔值`;

  function stringListError(value: unknown) {
    const list = asList(value);
    if (!list.length || list.some((entry) => typeof entry !== "string" || !entry.trim())) return "必须是非空字符串或非空字符串数组";
    return null;
  }

  function balanceKeyError(value: unknown) {
    if (typeof value === "string" && !value.trim()) return null;
    if (typeof value !== "string") return "必须是字符串；带用户 ID 的系统令牌请使用包含 key 和 user_id 的 JSON 对象字符串";
    if (!value.trimStart().startsWith("{")) return null;
    let entry;
    try { entry = JSON.parse(value); } catch { return "JSON 格式错误，请填写包含 key 和可选 user_id 的 JSON 对象字符串"; }
    if (!isObj(entry) || typeof entry.key !== "string" || !entry.key.trim()) return "JSON 对象必须包含非空字符串 key";
    const id = entry.user_id;
    if (Object.hasOwn(entry, "user_id") && !(typeof id === "number" && Number.isSafeInteger(id) && id > 0)
      && !(typeof id === "string" && /^\d+$/.test(id.trim()) && Number.isSafeInteger(Number(id.trim())) && Number(id.trim()) > 0)) {
      return "balance_key.user_id 必须是正安全整数或相应的数字字符串";
    }
    return null;
  }

  function accountProtocols(entry: unknown, fallback: PageProtocol = "responses"): PageProtocol[] {
    const value = isObj(entry) ? entry.protocols ?? entry.protocol : undefined;
    return value === undefined ? [fallback] : PROTOCOLS.filter((p) => asList(value).includes(p));
  }

  function providerProtocols(config: PageObject, keys?: string | string[]): PageProtocol[] {
    const entries = asList(config.key ?? config.apiKey);
    if (!entries.length) return [config.protocol ?? "responses"];
    const selected = entries.flatMap((entry, index) => {
      const id = isObj(entry) ? entry.id ?? `key-${index + 1}` : `key-${index + 1}`;
      return keys !== undefined && !asList(keys).includes(id) ? [] : accountProtocols(entry, config.protocol);
    });
    return [...new Set(selected)];
  }

  function accountKeyError(value: unknown) {
    if (typeof value === "string") return value.trim() ? null : "密钥不能为空";
    if (!isObj(value)) return "必须是密钥字符串、密钥对象或密钥池对象";
    if (value.protocols !== undefined && value.protocol !== undefined) return "不能同时配置 protocol 和 protocols";
    const protocols = value.protocols !== undefined ? value.protocols : typeof value.protocol === "string" ? [value.protocol] : value.protocol;
    if (protocols !== undefined && (!Array.isArray(protocols) || !protocols.length || protocols.some((p) => !PROTOCOLS.includes(p)))) {
      return "protocols 必须是 responses、anthropic、chat 组成的非空数组";
    }
    if (value.telegramAccount !== undefined && (typeof value.telegramAccount !== "string" || !ID_RE.test(value.telegramAccount))) return "telegramAccount 必须是有效的 Telegram 账号 ID";
    if (Object.hasOwn(value, "keys")) {
      if (!Array.isArray(value.keys) || !value.keys.length) return "keys 必须是非空数组";
      for (const [index, entry] of value.keys.entries()) {
        if (isObj(entry) && (entry.protocols !== undefined || entry.protocol !== undefined)) return `keys[${index}] 的协议请配置在账号池外层`;
        const bad = typeof entry === "string" ? (!entry.trim() ? "密钥不能为空" : null)
            : !isObj(entry) || typeof entry.key !== "string" || !entry.key.trim() ? "必须是密钥字符串或包含 key 的对象"
            : entry.cred !== undefined && typeof entry.cred !== "string" ? "cred 必须是字符串"
              : entry.balance_key !== undefined ? balanceKeyError(entry.balance_key) : null;
        if (bad) return `keys[${index}] ${bad}`;
      }
      if (value.id !== undefined && (typeof value.id !== "string" || !ID_RE.test(value.id))) return "id 必须是有效账号 ID";
      if (value.name !== undefined && (typeof value.name !== "string" || !value.name.trim())) return "name 必须是非空字符串";
      if (value.cred !== undefined && typeof value.cred !== "string") return "cred 必须是字符串";
      if (value.balance_key !== undefined) { const bad = balanceKeyError(value.balance_key); if (bad) return `balance_key ${bad}`; }
      return null;
    }
    if (typeof value.key !== "string" || !value.key.trim()) return "key 必须是非空字符串";
    if (value.id !== undefined && (typeof value.id !== "string" || !ID_RE.test(value.id))) return "id 必须是有效 key ID";
    if (value.name !== undefined && (typeof value.name !== "string" || !value.name.trim())) return "name 必须是非空字符串";
    if (value.cred !== undefined && typeof value.cred !== "string") return "cred 必须是字符串";
    if (value.balance_key !== undefined) { const bad = balanceKeyError(value.balance_key); if (bad) return `balance_key ${bad}`; }
    return null;
  }

  // 签到只做结构校验，不编译、执行代码或导入模块。合并前的图层允许省略继承字段。
  function checkinProblems(checkin: unknown, partial = false) {
    const errors: PageProblem[] = [];
    const add = (field: string, message: string) => errors.push({ field, message });
    if (checkin === undefined || checkin === false) return errors;
    if (!isObj(checkin)) { add("checkin", "必须是 false 或签到配置对象"); return errors; }
    if ((!partial || checkin.type !== undefined) && !["preset", "module", "code", "upload"].includes(checkin.type)) add("checkin.type", "必须是 preset、module、code 或 upload");
    if (Object.hasOwn(checkin, "credential") && (typeof checkin.credential !== "string" || !checkin.credential.trim())) add("checkin.credential", "旧版签到凭据必须是非空字符串");
    if (Object.hasOwn(checkin, "credentials") && (!Array.isArray(checkin.credentials) || !checkin.credentials.length
      || checkin.credentials.some((value) => typeof value !== "string" || !value.trim()))) add("checkin.credentials", "旧版签到凭据必须是非空字符串数组");
    if (checkin.refreshToken !== undefined && typeof checkin.refreshToken !== "string") add("checkin.refreshToken", "必须是字符串");
    if (checkin.headers !== undefined) {
      if (!isObj(checkin.headers) || Object.values(checkin.headers).some((value) => typeof value !== "string")) add("checkin.headers", "必须是名称到字符串值的对象");
      else if (Object.keys(checkin.headers).some((name) => /^(authorization|x-api-key|api-key|cookie|proxy-authorization)$/i.test(name))) add("checkin.headers", "不要包含认证信息或 Cookie，认证请使用 key");
    }
    if (checkin.type === "preset") {
      if (checkin.targetBalance !== undefined && (typeof checkin.targetBalance !== "number" || !Number.isFinite(checkin.targetBalance) || checkin.targetBalance < 0)) add("checkin.targetBalance", "必须是非负有限数值");
      if ((!partial || checkin.preset !== undefined) && !PRESETS.has(checkin.preset)) {
        const ids = Array.from(PRESETS.keys());
        const last = ids.pop();
        add("checkin.preset", last ? `必须是 ${ids.length ? `${ids.join("、")} 或 ` : ""}${last}` : "当前没有可用的签到预设");
      }
    } else if (!partial || ["module", "code", "upload"].includes(checkin.type)) {
      if ((!partial || checkin.source !== undefined) && (typeof checkin.source !== "string" || !checkin.source.trim())) add("checkin.source", "必须是非空字符串");
      else if (checkin.type === "module" && typeof checkin.source === "string"
        && /^[a-z][a-z0-9+.-]*:/i.test(checkin.source.trim()) && !/^[a-z]:[\\/]/i.test(checkin.source.trim())) add("checkin.source", "必须是本地模块路径，不能是 URL");
    }
    if (checkin.timeoutMs !== undefined && (!Number.isSafeInteger(checkin.timeoutMs) || checkin.timeoutMs < 100)) add("checkin.timeoutMs", "必须是至少 100 的整数");
    return errors;
  }

  // 新自定义配置默认使用函数体；旧本地路径只兼容读取，不当作代码带入新模式。
  function checkinForMode(checkin: unknown, mode: ""): undefined;
  function checkinForMode(checkin: unknown, mode: "disabled"): false;
  function checkinForMode(checkin: unknown, mode: "preset" | "custom" | "module" | "code" | "upload"): PageObject;
  function checkinForMode(checkin: unknown, mode: string): PageObject | false | undefined;
  function checkinForMode(checkin: unknown, mode: string): PageObject | false | undefined {
    if (mode === "") return undefined;
    if (mode === "disabled") return false;
    if (!["preset", "custom", "module", "code", "upload"].includes(mode)) throw new Error("未知签到方式");
    const { credential: _credential, credentials: _credentials, ...previous } = isObj(checkin) ? clone(checkin) : {};
    if (mode === "preset") return { ...previous, type: "preset", preset: previous.preset ?? defaultPreset };
    const type = mode === "custom" ? (["code", "upload"].includes(previous.type) ? previous.type : "code") : mode;
    return { ...previous, type, source: previous.type === "module" && type !== "module" ? "" : previous.source ?? "" };
  }

  // 手动声明的模型元数据。服务端只要求每项是对象；这里额外检查类型，避免写入会被宿主误读的值。
  function modelProblems(model: PageObject) {
    const out: string[] = [];
    const nonNeg = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
    if (model.id !== undefined && (typeof model.id !== "string" || !model.id.trim())) out.push("id 必须是非空字符串");
    if (model.name !== undefined && (typeof model.name !== "string" || !model.name.trim())) out.push("name 必须是非空字符串");
    if (model.keys !== undefined && !(typeof model.keys === "string" && ID_RE.test(model.keys))
      && !(Array.isArray(model.keys) && model.keys.length && model.keys.every((value) => typeof value === "string" && ID_RE.test(value)))) out.push("keys 必须是 key ID 或非空 key ID 数组");
    if (Object.hasOwn(model, "keyPools") || Object.hasOwn(model, "keyPool")) out.push("模型级 keyPools 已移除，请在供应商 key 中配置账号池");
    for (const k of ["tool_call", "reasoning", "temperature", "attachment"]) if (model[k] !== undefined && typeof model[k] !== "boolean") out.push(`${k} 必须是布尔值`);
    if (model.limit !== undefined) {
      if (!isObj(model.limit)) out.push("limit 必须是对象");
      else for (const k of ["context", "output"]) if (model.limit[k] !== undefined && !(Number.isSafeInteger(model.limit[k]) && model.limit[k] >= 0)) out.push(`limit.${k} 必须是非负整数`);
    }
    if (model.cost !== undefined) {
      if (!isObj(model.cost)) out.push("cost 必须是对象");
      else {
        for (const k of ["input", "output"]) if (model.cost[k] !== undefined && !nonNeg(model.cost[k])) out.push(`cost.${k} 必须是非负数`);
        const cache = model.cost.cache;
        if (cache !== undefined) {
          if (!isObj(cache)) out.push("cost.cache 必须是对象");
          else for (const k of ["read", "write"]) if (cache[k] !== undefined && !nonNeg(cache[k])) out.push(`cost.cache.${k} 必须是非负数`);
        }
      }
    }
    if (model.modalities !== undefined) {
      if (!isObj(model.modalities)) out.push("modalities 必须是对象");
      else for (const k of ["input", "output"]) {
        const list = model.modalities[k];
        if (list !== undefined && (!Array.isArray(list) || list.some((v) => typeof v !== "string" || !v.trim()))) out.push(`modalities.${k} 必须是字符串数组`);
      }
    }
    for (const k of ["variants", "options"]) if (model[k] !== undefined && !isObj(model[k])) out.push(`${k} 必须是对象`);
    if (model.headers !== undefined && (!isObj(model.headers) || Object.values(model.headers).some((v) => typeof v !== "string"))) out.push("headers 必须是名称到字符串值的对象");
    return out;
  }

  // ---------- pi catalog（与 lib/model-metadata.ts 保持同样的匹配和映射） ----------
  const CATALOG_URL = "https://pi.dev/api/models";
  const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
  const NATIVE_PROVIDERS = ["openai", "anthropic", "google", "deepseek", "xai", "mistral", "moonshotai", "minimax", "zai"];

  function hostOf(url: string | undefined) {
    if (url === undefined) return undefined;
    try { return new URL(url).host; } catch { return undefined; }
  }

  function catalogEntry(models: Record<string, PiCatalogModel>, id: string) {
    if (!models || typeof models !== "object" || !Object.hasOwn(models, id)) return;
    const model = models[id];
    if (!model || typeof model !== "object" || Array.isArray(model) || (model.type && model.type !== "chat")) return;
    if (model.input !== undefined && (!Array.isArray(model.input) || model.input.some((kind) => typeof kind !== "string"))) return;
    return model;
  }

  // id 可以是 "模型 ID"，也可以是 "catalog 供应商/模型 ID"。config 提供 id 与 baseURL 用于同源优先。
  function findCatalogModel(catalog: PiCatalogData, id: string, config: { id?: string; baseURL?: string | string[] } = {}): PiCatalogModel | undefined {
    const baseHosts = asList(config.baseURL).map(hostOf).filter(Boolean);
    const slash = id.indexOf("/");
    const namespace = slash < 0 ? "" : id.slice(0, slash);
    if (Object.hasOwn(catalog, namespace)) {
      const entry = catalogEntry(catalog[namespace], id.slice(slash + 1));
      if (entry) return entry;
    }
    const candidates = [];
    for (const [provider, models] of Object.entries(catalog)) {
      const model = catalogEntry(models, id);
      if (!model) continue;
      const native = NATIVE_PROVIDERS.indexOf(provider);
      const score = baseHosts.includes(hostOf(model.baseUrl)) ? -3 : provider === config.id ? -2
        : native >= 0 ? native : NATIVE_PROVIDERS.length;
      candidates.push({ model, provider, score });
    }
    candidates.sort((a, b) => a.score - b.score || a.provider.localeCompare(b.provider));
    return candidates[0]?.model;
  }

  function catalogMetadata(source: PiCatalogModel, fallbackName: string): PiModelMetadata {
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
  function fillModel(model: PageObject, meta: PiModelMetadata, overwrite = false) {
    let count = 0;
    const put = (path: string[], value: unknown) => {
      if (getPath(model, path) !== undefined && !overwrite) return;
      if (JSON.stringify(getPath(model, path)) === JSON.stringify(value)) return;
      setPath(model, path, clone(value)); count++;
    };
    put(["name"], meta.name);
    for (const k of ["reasoning", "temperature", "attachment"] as const) put([k], meta[k]);
    put(["modalities", "input"], meta.modalities.input);
    put(["modalities", "output"], meta.modalities.output);
    put(["cost", "input"], meta.cost.input);
    put(["cost", "output"], meta.cost.output);
    put(["cost", "cache", "read"], meta.cost.cache.read);
    put(["cost", "cache", "write"], meta.cost.cache.write);
    put(["limit", "context"], meta.limit.context);
    put(["limit", "output"], meta.limit.output);
    const levels = Object.keys(meta.variants), current = isObj(model.variants) ? model.variants : {};
    const next: PageObject = {};
    for (const level of levels) next[level] = current[level] ?? {};
    if (!overwrite) for (const [level, value] of Object.entries(current)) next[level] ??= value;
    if (Object.keys(next).length && JSON.stringify(Object.keys(next).sort()) !== JSON.stringify(Object.keys(current).sort())) { model.variants = next; count++; }
    else if (overwrite && !Object.keys(next).length && Object.keys(current).length) { delete model.variants; count++; }
    return count;
  }

  // 校验单层（defaultTemplate / 模板 / 供应商）中已填写字段的类型与范围。
  function validateLayer(cfg: PageObject, { partialCheckin = false } = {}) {
    const errors = checkinProblems(cfg.checkin, partialCheckin);
    const add = (field: string, message: string) => errors.push({ field, message });
    const int = (field: string, value: unknown, { min = 0, max = Infinity, zero = true } = {}) => {
      if (value === undefined) return;
      const ok = typeof value === "number" && Number.isSafeInteger(value) && value <= max && (value === 0 ? zero : value >= min);
      if (!ok) add(field, max === Infinity ? `必须是${zero ? " 0（不限）或" : ""}至少 ${min} 的整数` : `必须是 ${min}–${max} 的整数`);
    };
    const ratio = (field: string, value: unknown) => {
      if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1)) add(field, "必须大于 0 且不大于 1");
    };
    const text = (field: string, value: unknown) => {
      if (value !== undefined && (typeof value !== "string" || !value.trim())) add(field, "必须是非空字符串");
    };
    if (cfg.enabled !== undefined && typeof cfg.enabled !== "boolean") add("enabled", "必须是布尔值");
    for (const field of BOOLEANS) if (cfg[field] !== undefined && typeof cfg[field] !== "boolean") add(field, "必须是布尔值");
    if (cfg.proxy !== undefined) {
      if (!isObj(cfg.proxy)) add("proxy", "必须是代理配置对象");
      else {
        if (cfg.proxy.mode !== undefined && !["direct", "system", "magpie", "custom"].includes(cfg.proxy.mode))
          add("proxy.mode", "必须是 direct、system、magpie 或 custom");
        if (cfg.proxy.url !== undefined && typeof cfg.proxy.url !== "string") add("proxy.url", "必须是字符串");
        if (cfg.proxy.url !== undefined || (cfg.proxy.mode === "custom" && !partialCheckin)) {
          try {
            const url = new URL(cfg.proxy.url);
            if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.port === "0"
              || url.pathname !== "/" || url.search || url.hash) throw new Error();
            decodeURIComponent(url.username); decodeURIComponent(url.password);
          } catch { add("proxy.url", "请填写完整的 HTTP(S) 代理地址，可包含用户名和密码"); }
        }
      }
    }
    if (cfg.checkinCron !== undefined && !checkinCron.parse(cfg.checkinCron)) add("checkinCron", checkinCron.invalidMessage);
    if (cfg.balance !== undefined && !balanceChoice(cfg.balance)) add("balance", BALANCE_ERROR + "，或预设、自定义查询对象");
    if (balanceChoice(cfg.balance) === "custom") {
      const { source, type } = cfg.balance;
      if (typeof source !== "string" || !source.trim()) add("balance.source", "请填写余额查询代码或模块路径");
      else if (type === "module" && /^[a-z][a-z0-9+.-]*:/i.test(source.trim()) && !/^[a-z]:[\\/]/i.test(source.trim()))
        add("balance.source", "必须是本地模块路径");
    }
    text("name", cfg.name);
    if (cfg.protocols !== undefined) add("protocols", "请配置在 API key 账号或账号池内");
    if (cfg.protocol !== undefined && !PROTOCOLS.includes(cfg.protocol)) add("protocol", "必须是 responses、chat 或 anthropic");
    int("maxMessages", cfg.maxMessages, { min: 0, max: 100000 });
    if (cfg.maxRequests !== undefined) {
      const mr = cfg.maxRequests;
      const valid = (typeof mr === "number" && Number.isSafeInteger(mr) && mr >= 0 && mr <= 100000)
        || (Array.isArray(mr) && mr.length === 2
          && mr.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 1 && n <= 100000)
          && mr[0] <= mr[1]);
      if (!valid) add("maxRequests", "必须是 0–100000 的整数，或 [最小, 最大] 整数范围（1–100000 且最小不超过最大）");
    }
    if (cfg.compactionMode !== undefined && cfg.compactionMode !== "off") {
      const modes = asList(cfg.compactionMode);
      if (!modes.length || new Set(modes).size !== modes.length || modes.some(m => !["responses", "model", "pack"].includes(m)))
        add("compactionMode", "请选择一个或多个不重复的压缩方式，或选择 off 关闭");
    }
    int("compactionTimeoutMs", cfg.compactionTimeoutMs, { min: 100 });
    if (cfg.messageLimitFormat !== undefined && !["line", "dialogue"].includes(cfg.messageLimitFormat)) add("messageLimitFormat", "必须是 line 或 dialogue");
    if (cfg.sessionRotationFormat !== undefined && !["off", "line", "dialogue", "newSession"].includes(cfg.sessionRotationFormat)) add("sessionRotationFormat", "必须是 off、dialogue、newSession 或 line");
    int("timeoutMs", cfg.timeoutMs, { min: 100 });
    int("modelCacheHours", cfg.modelCacheHours, { min: 0, max: 8760 });
    int("balanceCacheMinutes", cfg.balanceCacheMinutes, { min: 0, max: 525600 });
    if (cfg.retry !== undefined) {
      if (!isObj(cfg.retry)) add("retry", "必须是对象");
      else {
        const count = (field: string, value: unknown) => {
          if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 20)) add(field, "必须是 0–20 的整数");
        };
        const delay = (field: string, value: unknown) => {
          if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 600000)) add(field, "必须是 0–600000 的整数");
        };
        count("retry.sameKeyRetries", cfg.retry.sameKeyRetries);
        count("retry.maxRetries", cfg.retry.maxRetries);
        delay("retry.initialDelayMs", cfg.retry.initialDelayMs);
        delay("retry.maxDelayMs", cfg.retry.maxDelayMs);
        if (cfg.retry.pool !== undefined) {
          if (!isObj(cfg.retry.pool)) add("retry.pool", "必须是对象");
          else {
            count("retry.pool.sameKeyRetries", cfg.retry.pool.sameKeyRetries);
            count("retry.pool.switchKeyRetries", cfg.retry.pool.switchKeyRetries);
          }
        }
      }
    }
    ratio("compactionTargetRatio", cfg.compactionTargetRatio);
    ratio("maxRetainedRatio", cfg.maxRetainedRatio);
    const events = cfg.postCompactionEvents;
    if (events !== undefined && (!Array.isArray(events) || !events.length || new Set(events).size !== events.length
      || events.some((event) => event !== "compaction" && event !== "sessionRotation"))) {
      add("postCompactionEvents", "必须是非空数组，compaction 和 sessionRotation 各可选一次");
    }
    for (const field of ["contextWindowPrompt", "postCompactionInput"]) {
      const value = cfg[field];
      if (value !== undefined && typeof value !== "boolean" && (typeof value !== "string" || !value.trim())) add(field, "必须是布尔值或非空字符串");
    }
    if (cfg.gateway !== undefined) {
      if (!isObj(cfg.gateway)) add("gateway", "必须是对象");
      else {
        for (const key of Object.keys(cfg.gateway)) if (key !== "headers" && key !== "body") add(`gateway.${key}`, "不是支持的配置字段");
        for (const kind of ["headers", "body"]) {
          const policy = cfg.gateway[kind];
          if (policy === undefined) continue;
          const path = `gateway.${kind}`;
          if (!isObj(policy)) { add(path, "必须是对象"); continue; }
          for (const key of Object.keys(policy)) if (key !== "mode" && key !== "fields") add(`${path}.${key}`, "不是支持的配置字段");
          if (policy.mode !== undefined && !["whitelist", "blacklist", "permissive"].includes(policy.mode)) {
            add(`${path}.mode`, "必须是 whitelist、blacklist 或 permissive");
          }
          if (policy.fields !== undefined && (!Array.isArray(policy.fields) || policy.fields.some((x: unknown) => typeof x !== "string" || !x.trim()))) {
            add(`${path}.fields`, "必须是非空字符串组成的数组");
          }
        }
      }
    }
    if (cfg.headers !== undefined) {
      if (!isObj(cfg.headers) || Object.values(cfg.headers).some((v) => typeof v !== "string")) add("headers", "必须是名称到字符串值的对象");
      else if (Object.keys(cfg.headers).some((name) => /^(authorization|x-api-key|api-key)$/i.test(name))) add("headers", "不要在 headers 中放认证信息，请使用 key");
    }
    if (cfg.responses !== undefined) {
      if (!isObj(cfg.responses)) add("responses", "必须是对象");
      else {
        if (cfg.responses.enabled !== undefined && typeof cfg.responses.enabled !== "boolean") add("responses.enabled", "必须是布尔值");
        int("responses.timeoutMs", cfg.responses.timeoutMs);
      }
    }
    if (cfg.summary !== undefined) {
      const s = cfg.summary;
      if (!isObj(s)) add("summary", "必须是对象");
      else {
        if (s.enabled !== undefined && typeof s.enabled !== "boolean") add("summary.enabled", "必须是布尔值");
        if (s.useCurrentModel !== undefined && typeof s.useCurrentModel !== "boolean") add("summary.useCurrentModel", "必须是布尔值");
        if (s.provider !== undefined && (typeof s.provider !== "string" || !ID_RE.test(s.provider))) add("summary.provider", "必须是有效的供应商 ID");
        text("summary.model", s.model); text("summary.prompt", s.prompt);
        int("summary.timeoutMs", s.timeoutMs, { min: 100 });
        int("summary.maxTokens", s.maxTokens, { min: 1 });
        int("summary.maxInputChars", s.maxInputChars, { min: 1 });
      }
    }
    if (cfg.baseURL !== undefined) {
      const bad = stringListError(cfg.baseURL);
      if (bad) add("baseURL", bad);
      else for (const url of asList(cfg.baseURL)) { const message = checkBase(url); if (message) { add("baseURL", `${url}：${message}`); break; } }
    }
    for (const field of ["key", "apiKey"]) if (cfg[field] !== undefined) {
      const entries = Array.isArray(cfg[field]) ? cfg[field] : [cfg[field]];
      if (!entries.length) add(field, "至少需要一个账号");
      else for (const [index, value] of entries.entries()) { const bad = accountKeyError(value); if (bad) { add(field, `${index + 1}：${bad}`); break; } }
    }
    if (Object.hasOwn(cfg, "balance_key")) add("balance_key", "配置级 balance_key 已移除，请迁移到 key / apiKey 账号对象内，与 key / keys 和 cred 同级；值必须是字符串");
    if (cfg.key !== undefined && cfg.apiKey !== undefined && JSON.stringify(cfg.key) !== JSON.stringify(cfg.apiKey)) add("key", "key 与 apiKey 不一致");
    if (cfg.keyPools !== undefined) add("keyPools", "已移除，请将池配置迁移到 key 对象的 keys");
    if (cfg.models !== undefined) {
      const m = cfg.models;
      if (Array.isArray(m)) {
        if (!m.length || m.some((id) => typeof id !== "string" || !id.trim())) add("models", "请填写模型 ID，不能有空项");
      } else if (isObj(m)) {
        if (!Object.keys(m).length) add("models", "请至少填写一个模型");
        else for (const [alias, model] of Object.entries(m)) {
          if (!alias.trim()) { add("models", "模型别名不能为空"); break; }
          if (!isObj(model)) { add("models", `${alias}：必须是对象`); break; }
          for (const message of modelProblems(model)) add("models", `${alias}：${message}`);
        }
      } else add("models", "必须是模型 ID 数组或模型对象");
    }
    return errors;
  }

  const DEFAULT_TAKEOVER_ID = "advanced-provider";
  const TAKEOVER_META_FIELDS = ["targets", "protocol", "name", "tool_call", "reasoning", "temperature", "attachment", "modalities", "cost", "limit", "options", "variants"];
  const TAKEOVER_BOOLS = ["tool_call", "reasoning", "temperature", "attachment"];

  function takeoverProblems(value: unknown, providers?: PageObject): PageProblem[] {
    const problems: PageProblem[] = [];
    const add = (field: string, message: string) => { problems.push({ field, message }); };
    if (value === undefined) return problems;
    if (!isObj(value)) { add("takeoverRouting", "必须是对象"); return problems; }
    for (const key of Object.keys(value)) if (!["enabled", "perProvider", "provider", "order", "metadata"].includes(key)) add(`takeoverRouting.${key}`, "不是支持的配置字段");
    if (value.perProvider !== undefined && typeof value.perProvider !== "boolean") add("takeoverRouting.perProvider", "必须是布尔值");
    if (value.enabled !== undefined && typeof value.enabled !== "boolean") add("takeoverRouting.enabled", "必须是布尔值");
    const provider = value.provider === undefined ? {} : value.provider;
    if (!isObj(provider)) add("takeoverRouting.provider", "必须是对象");
    else {
      for (const key of Object.keys(provider)) if (key !== "id" && key !== "name") add(`takeoverRouting.provider.${key}`, "不是支持的声明字段");
      const id = provider.id === undefined ? DEFAULT_TAKEOVER_ID : provider.id;
      if (typeof id !== "string" || !ID_RE.test(id)) add("takeoverRouting.provider.id", "ID 只能用小写字母、数字、_ 或 -，且以字母或数字开头");
      else if (value.enabled === true && isObj(providers) && Object.hasOwn(providers, id)) {
        add("takeoverRouting.provider.id", `公开供应商 ID ${id} 与上游供应商重复，请修改其中一个 ID`);
      }
      if (provider.name !== undefined && (typeof provider.name !== "string" || !provider.name.trim())) add("takeoverRouting.provider.name", "必须是非空字符串");
    }
    if (value.order !== undefined && (!Array.isArray(value.order) || value.order.some((entry) => typeof entry !== "string" || !entry.trim()))) {
      add("takeoverRouting.order", "必须是供应商 ID 字符串数组");
    }
    if (value.metadata !== undefined) {
      if (!isObj(value.metadata)) add("takeoverRouting.metadata", "必须是对象");
      else for (const [alias, raw] of Object.entries(value.metadata)) {
        const base = `takeoverRouting.metadata.${alias}`;
        if (!alias.trim()) { add("takeoverRouting.metadata", "模型别名不能为空"); continue; }
        if (!isObj(raw)) { add(base, "必须是对象"); continue; }
        for (const key of Object.keys(raw)) if (!TAKEOVER_META_FIELDS.includes(key)) add(`${base}.${key}`, "不是支持的声明字段");
        if (raw.targets !== undefined && (!Array.isArray(raw.targets) || !raw.targets.length || raw.targets.some((item) => typeof item !== "string" || !item.trim()))) {
          add(`${base}.targets`, "必须是非空字符串数组");
        }
        if (raw.protocol !== undefined && !PROTOCOLS.includes(raw.protocol)) add(`${base}.protocol`, "必须是 responses、chat 或 anthropic");
        if (raw.name !== undefined && (typeof raw.name !== "string" || !raw.name.trim())) add(`${base}.name`, "必须是非空字符串");
        for (const field of TAKEOVER_BOOLS) if (raw[field] !== undefined && typeof raw[field] !== "boolean") add(`${base}.${field}`, "必须是布尔值");
        for (const field of ["modalities", "cost", "limit", "options", "variants"]) if (raw[field] !== undefined && !isObj(raw[field])) add(`${base}.${field}`, "必须是对象");
        if (isObj(raw.modalities)) for (const kind of ["input", "output"]) {
          const list = raw.modalities[kind];
          if (list !== undefined && (!Array.isArray(list) || !list.length || list.some((entry) => typeof entry !== "string" || !entry.trim()))) add(`${base}.modalities.${kind}`, "必须是非空字符串数组");
        }
        if (isObj(raw.limit)) for (const field of ["context", "output"]) {
          const entry = raw.limit[field];
          if (entry !== undefined && (!Number.isSafeInteger(entry) || entry <= 0)) add(`${base}.limit.${field}`, "必须是正整数");
        }
        if (isObj(raw.cost)) {
          for (const field of ["input", "output"]) {
            const entry = raw.cost[field];
            if (entry !== undefined && (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0)) add(`${base}.cost.${field}`, "必须是非负数值");
          }
          if (raw.cost.cache !== undefined) {
            if (!isObj(raw.cost.cache)) add(`${base}.cost.cache`, "必须是对象");
            else for (const field of ["read", "write"]) {
              const entry = raw.cost.cache[field];
              if (entry !== undefined && (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0)) add(`${base}.cost.cache.${field}`, "必须是非负数值");
            }
          }
        }
        if (isObj(raw.variants)) for (const [name, variant] of Object.entries(raw.variants)) {
          if (!isObj(variant)) add(`${base}.variants.${name}`, "必须是对象");
        }
      }
    }
    return problems;
  }

  function effectiveRouteOrder(order: unknown, providerIds: string[]) {
    const listed = Array.isArray(order) ? order.filter((id): id is string => typeof id === "string") : [];
    const available = new Set(providerIds);
    const result = listed.filter((id, index) => available.has(id) && listed.indexOf(id) === index);
    for (const id of providerIds) if (!result.includes(id)) result.push(id);
    return result;
  }

  function takeoverDerived(options: PageObject, discovered: Record<string, string[]> = {}, targets?: Map<string, string>) {
    const providers = isObj(options.providers) ? options.providers : {};
    const enabled = Object.entries(providers).filter(([, cfg]) => isObj(cfg) && cfg.enabled !== false);
    const routing = isObj(options.takeoverRouting) ? options.takeoverRouting : {};
    const order = effectiveRouteOrder(routing.perProvider === true ? undefined : routing.order, enabled.map(([id]) => id));
    const result: Record<string, { providers: string[]; protocols: string[] }> = {};
    for (const id of order) {
      const cfg = mergedFor(options, providers[id]);
      const models = cfg.models;
      const aliases = Array.isArray(models) ? models.filter((entry): entry is string => typeof entry === "string")
        : isObj(models) ? Object.keys(models) : discovered[id] ?? [];
      for (const sourceAlias of aliases) {
        const alias = routing.perProvider === true ? `${id}/${sourceAlias}` : sourceAlias;
        if (!Object.hasOwn(result, alias)) Object.defineProperty(result, alias, { value: { providers: [], protocols: [] }, enumerable: true });
        const entry = result[alias];
        if (!entry.providers.includes(id)) entry.providers.push(id);
        const keys = isObj(models) && isObj(models[sourceAlias]) ? models[sourceAlias].keys : undefined;
        const protocols = providerProtocols(cfg, keys);
        for (const protocol of protocols) if (!entry.protocols.includes(protocol)) entry.protocols.push(protocol);
        if (targets) {
          if (!targets.has(sourceAlias)) targets.set(sourceAlias, protocols[0]);
          targets.set(`${id}/${sourceAlias}`, protocols[0]);
        }
      }
    }
    return result;
  }

  const mergedFor = (options: PageObject, config: PageObject) => {
    const templates = isObj(options.templates) ? options.templates : {};
    const defaults = isObj(options.defaultTemplate) ? options.defaultTemplate : {};
    const merged = mergeConfig({}, defaults);
    for (const name of asList(config.templates)) if (isObj(templates[name])) mergeConfig(merged, templates[name]);
    const { templates: _t, ...own } = config;
    return mergeConfig(merged, own);
  };

  const hasLegacyCheckinCredentials = (options: PageObject) => {
    const hasLegacy = (layer: PageObject | undefined) => isObj(layer?.checkin)
      && (Object.hasOwn(layer.checkin, "credential") || Object.hasOwn(layer.checkin, "credentials"));
    return hasLegacy(options.defaultTemplate)
      || Object.values(isObj(options.templates) ? options.templates : {}).some(hasLegacy)
      || Object.values(isObj(options.providers) ? options.providers : {}).some(hasLegacy);
  };

  function migrateLegacyCheckinCredentials(options: PageObject) {
    const migrated = clone(options);
    const providers = isObj(migrated.providers) ? migrated.providers : {};
    let accounts = 0;
    for (const [id, provider] of Object.entries(providers)) {
      if (!isObj(provider)) continue;
      const effective = mergedFor(migrated, provider);
      const checkin = effective.checkin;
      if (!isObj(checkin) || (!Object.hasOwn(checkin, "credential") && !Object.hasOwn(checkin, "credentials"))) continue;
      const legacy = Object.hasOwn(checkin, "credentials");
      const credentials = legacy
        ? Array.isArray(checkin.credentials) ? checkin.credentials.map((value) => typeof value === "string" ? value.trim() : value) : null
        : typeof checkin.credential === "string" ? [checkin.credential] : null;
      if (!Array.isArray(credentials) || !credentials.length
        || credentials.some((value) => typeof value !== "string" || (legacy && !value.trim()))) {
        throw new Error(`${id}.checkin.credential(s) 无法迁移：请提供有效的签到凭据`);
      }
      const source = effective.key ?? effective.apiKey;
      const entries: unknown[] = Array.isArray(source) ? source : source === undefined ? [] : [source];
      if (!entries.length) throw new Error(`${id}.checkin.credential(s) 无法迁移：请先配置 API key`);
      const needsMigration = entries.some((entry) => typeof entry === "string" || !isObj(entry) || entry.cred === undefined);
      if (needsMigration && credentials.length > 1 && credentials.length !== entries.length) {
        throw new Error(`${id}.checkin.credentials 数量必须为 1 或与 API key 账号数量一致，才能迁移`);
      }
      const mapped = entries.map((entry, index) => {
        const cred = credentials.length === 1 ? credentials[0] : credentials[index];
        if (typeof entry === "string") return { key: entry, cred };
        if (!isObj(entry)) return entry;
        return entry.cred === undefined ? { ...entry, cred } : entry;
      });
      const key = Array.isArray(source) ? mapped : mapped[0];
      provider.key = clone(key);
      if (effective.apiKey !== undefined) provider.apiKey = clone(key);
      accounts += entries.length;
    }
    if (!accounts) throw new Error("没有找到可迁移的供应商账号");

    const stripLegacy = (layer: PageObject | undefined) => {
      if (!isObj(layer?.checkin)) return;
      delete layer.checkin.credential;
      delete layer.checkin.credentials;
    };
    stripLegacy(migrated.defaultTemplate);
    for (const layer of Object.values(isObj(migrated.templates) ? migrated.templates : {})) stripLegacy(layer);
    for (const layer of Object.values(providers)) stripLegacy(layer);
    return { options: migrated, accounts };
  }

  // 返回 [{ scope, field, message }]；scope 为 defaultTemplate、template:<名称> 或 provider:<ID>。
  function validateAll(options: PageObject) {
    const errors: PageError[] = [];
    const add = (scope: PageScope, field: string, message: string) => errors.push({ scope, field, message });
    const layer = (scope: PageScope, cfg: PageObject) => { for (const e of validateLayer(cfg, { partialCheckin: true })) add(scope, e.field, e.message); };
    const rejectTelegram = (scope: PageScope, layer: PageObject) => {
      if (Object.hasOwn(layer, "telegramAccounts")) add(scope, "telegramAccounts", "telegramAccounts 只能配置在顶层");
    };
    const hours = options.catalogCacheHours;
    if (hours !== undefined && (!Number.isSafeInteger(hours) || hours < 0 || hours > 8760)) add("settings", "catalogCacheHours", "必须是 0–8760 的整数");
    const historyHours = options.requestHistoryHours;
    if (historyHours !== undefined && (!Number.isSafeInteger(historyHours) || historyHours < 1 || historyHours > 8760)) add("settings", "requestHistoryHours", "必须是 1–8760 的整数");
    const rejectGlobalFields = (scope: PageScope, layer: PageObject, path: string) => {
      if (Object.hasOwn(layer, "catalogCacheHours")) add(scope, "catalogCacheHours", path + "catalogCacheHours 只能配置在顶层");
      if (Object.hasOwn(layer, "requestHistoryHours")) add(scope, "requestHistoryHours", path + "requestHistoryHours 只能配置在顶层");
      if (Object.hasOwn(layer, "takeoverRouting")) add(scope, "takeoverRouting", `${path}takeoverRouting 只能配置在顶层`);
    };
    for (const e of takeoverProblems(options.takeoverRouting, options.providers)) add("routes", e.field, e.message);
    const problem = globalThis.AutocompactTelegramConfig.problem(options.telegramAccounts);
    if (problem) add("telegram", "telegramAccounts", problem);
    if (Object.hasOwn(options, "provider")) add("root", "provider", "顶层 provider 已移除，请改用 providers");
    if (options.defaultTemplate !== undefined) {
      if (!isObj(options.defaultTemplate)) add("defaultTemplate", "", "defaultTemplate 必须是配置对象");
      else {
        rejectTelegram("defaultTemplate", options.defaultTemplate);
        rejectGlobalFields("defaultTemplate", options.defaultTemplate, "默认模板 ");
        layer("defaultTemplate", options.defaultTemplate);
      }
    }
    const templates = options.templates ?? {};
    if (!isObj(templates)) add("root", "templates", "templates 必须是对象");
    else for (const [name, template] of Object.entries(templates)) {
      if (!name.trim()) add(`template:${name}`, "name", "模板 ID 不能为空");
      if (!isObj(template)) add(`template:${name}`, "", "模板必须是配置对象");
      else { rejectTelegram(`template:${name}`, template); rejectGlobalFields(`template:${name}`, template, "模板 "); layer(`template:${name}`, template); }
    }
    if (options.providers === undefined) return errors;
    if (!isObj(options.providers)) { add("root", "providers", "providers 必须是对象"); return errors; }
    const entries = Object.entries(options.providers);
    if (entries.length > MAX_PROVIDERS) add("root", "providers", `最多支持 ${MAX_PROVIDERS} 个供应商`);
    const merged: Record<string, PageObject> = {};
    for (const [id, config] of entries) {
      const scope = `provider:${id}` as const;
      if (!isObj(config)) { add(scope, "", "供应商必须是配置对象"); continue; }
      rejectTelegram(scope, config);
      rejectGlobalFields(scope, config, "供应商 ");
      if (!ID_RE.test(id)) add(scope, "id", "ID 只能用小写字母、数字、_ 或 -，且以字母或数字开头");
      const refs = config.templates ?? [];
      if (!Array.isArray(refs) || refs.some((name) => typeof name !== "string" || !isObj(templates) || !Object.hasOwn(templates, name))) {
        add(scope, "templates", "必须引用已定义的模板"); continue;
      }
      merged[id] = mergedFor(options, config);
      if (config.enabled === false) {
        if (Object.hasOwn(config, "balance_key")) add(scope, "balance_key", "配置级 balance_key 已移除，请迁移到 key / apiKey 账号对象内，与 key / keys 和 cred 同级；值必须是字符串");
        continue;
      }
      layer(scope, config);
    }
    const hasLayerError = (scope: PageScope, field: string) => errors.some((e) => e.scope === scope && (e.field === field || e.field.startsWith(`${field}.`)));
    for (const [id, config] of entries) {
      if (!isObj(config) || config.enabled === false || !merged[id]) continue;
      const scope = `provider:${id}` as const, cfg = merged[id];
      if (cfg.proxy?.mode === "custom" && cfg.proxy.url === undefined && !hasLayerError(scope, "proxy"))
        add(scope, "proxy.url", "请填写完整的 HTTP(S) 代理地址，可包含用户名和密码");
      // 必填项及依赖 type 的路径规则必须在递归合并后检查。
      for (const e of checkinProblems(cfg.checkin)) if (!errors.some((error) => error.scope === scope && error.field === e.field)) add(scope, e.field, e.message);
      const preset = cfg.checkin?.type === "preset" ? PRESETS.get(cfg.checkin.preset) : undefined;
      const wallet = balances.get(balanceChoice(cfg.balance ?? true) ?? "");
      if (wallet?.baseURLs || preset?.baseURLs) {
        const first = asList(cfg.baseURL)[0];
        if (typeof first === "string" && !checkBase(first)) {
          const base = new URL(first).href.replace(/\/+$/, "");
          if (wallet?.baseURLs && !wallet.baseURLs.includes(base))
            add(scope, "baseURL", `${wallet.name} 的首个 Base URL 必须是 ${wallet.baseURLs.join(" 或 ")}`);
          else if (preset?.baseURLs && !preset.baseURLs.includes(base))
            add(scope, "baseURL", `${preset.name} 的首个 Base URL 必须是 ${preset.baseURLs.join(" 或 ")}`);
        }
      }
      if (preset?.credential.validateLogin) {
        const accounts = asList(cfg.key ?? cfg.apiKey);
        const legacy = asList(cfg.checkin?.credentials ?? cfg.checkin?.credential);
        if (accounts.some((entry, index) => {
          const cred = entry?.cred ?? (typeof entry === "string" ? cfg.cred : undefined) ?? legacy[legacy.length === 1 ? 0 : index];
          if (cred === undefined || (typeof cred === "string" && !cred.trim())) return false;
          try {
            const { username, secret } = JSON.parse(cred);
            return typeof username !== "string" || typeof secret !== "string" || !username.trim() || !secret
              || username.length > 512 || secret.length > 16 * 1024 || new TextEncoder().encode(cred).length > 32 * 1024
              || /[\x00-\x1f\x7f]/.test(username) || /[\x00-\x1f\x7f]/.test(secret);
          } catch { return true; }
        })) add(scope, "key", `${preset.name} 的 cred 必须包含用户名和登录口令`);
      }
      if (cfg.baseURL === undefined && !hasLayerError(scope, "baseURL")) add(scope, "baseURL", "请填写 Base URL");
      if (cfg.key === undefined && cfg.apiKey === undefined) add(scope, "key", "请填写密钥或密钥账号列表");
      const supported = providerProtocols(cfg);
      const modes = asList(cfg.compactionMode);
      if (modes.length === 1 && modes[0] === "responses" && !supported.includes("responses")) add(scope, "compactionMode", "Responses 压缩需要至少一个支持 responses 的账号");
      if (cfg.enableWebSocket === true && !supported.includes("responses")) add(scope, "enableWebSocket", "需要至少一个支持 responses 的账号");
      if (cfg.enableSearch === true && !supported.some((p) => p === "responses" || p === "anthropic")) add(scope, "enableSearch", "需要至少一个支持 responses 或 anthropic 的账号");
      const summary = cfg.summary;
      const summarizeOnRotation = cfg.maxRequests && cfg.sessionRotationFormat && cfg.sessionRotationFormat !== "off";
      if ((!cfg.compactionMode || modes.includes("model") || summarizeOnRotation) && isObj(summary) && !summary.useCurrentModel && !hasLayerError(scope, "summary")) {
        if (summary.provider === undefined || summary.provider === id) {
          if (summary.useCurrentModel === false && !summary.model) add(scope, "summary.model", "请选择或填写压缩模型");
        } else if (typeof summary.provider === "string" && ID_RE.test(summary.provider)) {
          const target = options.providers[summary.provider];
          if (!isObj(target) || target.enabled === false) add(scope, "summary.provider", `供应商 ${summary.provider} 不存在或已禁用`);
          else if (merged[summary.provider]?.models === undefined && summary.model === undefined) add(scope, "summary.model", "目标供应商未配置模型，请填写摘要模型");
        }
      }
    }
    return errors;
  }

  const BALANCE_SPECS: Record<string, BalanceSpec> = {
    ...Object.fromEntries([...balances].map(([id, preset]) => [id, { ...preset, tag: preset.fallbackToApiKey ? "可选" : "必填" }])),
    custom: { name: "自定义", tag: "必填", summary: "填写 balance_key 供脚本查询。", hint: "脚本通过 ctx.key 和 ctx.userId 读取余额令牌与可选用户 ID。" },
    none: { name: "不获取", tag: "未使用", summary: "不查询余额，无需填写 balance_key。", hint: "余额查询已关闭，该值暂不使用。" },
  } as const;
  function balanceChoice(value: unknown) {
    if (typeof value === "boolean") return value ? defaultBalance : "none";
    if (isObj(value)) {
      if (value.type === "preset" && balances.has(value.preset)) return value.preset as string;
      if (["code", "upload", "module"].includes(value.type)) return "custom" as const;
    }
    if (typeof value === "string" && BALANCE_STYLES.includes(value)) return value;
    return undefined;
  }
  function mergedCheckin(inherited: unknown, own: unknown) {
    return mergeConfig({ checkin: clone(inherited) }, own === undefined ? {} : { checkin: own }).checkin as PageObject | undefined;
  }
  globalThis.AutocompactLogic = { BALANCE_IDS, BALANCE_SPECS, balanceChoice, mergedCheckin, ID_RE, DEFAULT_TAKEOVER_ID, MAX_PROVIDERS, PROTOCOLS, accountProtocols, providerProtocols, PRESETS, CATALOG_URL, LEVELS, isObj, clone, mergeConfig, mergedFor, getPath, setPath, renameKey, asList,
    checkinCron, pruned, checkinAccount,
    hasLegacyCheckinCredentials, migrateLegacyCheckinCredentials, checkinForMode, modelProblems, findCatalogModel, catalogMetadata, fillModel, validateLayer, validateAll,
    takeoverProblems, effectiveRouteOrder, takeoverDerived };
})();
