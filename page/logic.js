// 配置页的纯逻辑：合并、路径读写与校验。校验规则与 lib/provider-config.js、
// lib/provider-plugin.js 保持一致；test/page-logic.test.js 会交叉验证两者。
(() => {
  const ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
  const MAX_PROVIDERS = 64;
  const PROTOCOLS = ["responses", "chat", "anthropic"];
  const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  // 与 provider-plugin.js 的 mergeConfig 相同：对象递归合并，其余整项替换。
  function mergeConfig(target, source) {
    for (const [key, value] of Object.entries(source)) {
      if (isObj(value) && isObj(target[key])) target[key] = mergeConfig({ ...target[key] }, value);
      else target[key] = clone(value);
    }
    return target;
  }

  function getPath(obj, path) {
    let cur = obj;
    for (const key of path) { if (!isObj(cur)) return undefined; cur = cur[key]; }
    return cur;
  }

  // value 为 undefined 时删除该字段，并清理因此变空的父对象（不含根）。
  function setPath(obj, path, value) {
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
  function renameKey(obj, from, to) {
    const entries = Object.entries(obj);
    for (const key of Object.keys(obj)) delete obj[key];
    for (const [key, value] of entries) obj[key === from ? to : key] = value;
  }

  const asList = (value) => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

  function checkBase(value) {
    let url;
    try { url = new URL(value.trim()); } catch { return "必须是完整的 HTTP(S) API 根地址"; }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return "不能含凭据、查询参数或片段";
    if (/\/(responses|chat\/completions|messages)\/?$/.test(url.pathname)) return "请填写 API 根地址（例如 /v1），不要包含 /responses、/chat/completions 或 /messages";
    return null;
  }

  const BOOLEANS = ["http1Only", "rejectUnauthorized", "diagnostics", "compactionNotice", "enablePack", "enableAlphaSearch", "enableSearch", "enableWebSocket"];
  const TEXTS = ["stateDir", "name", "icon"];

  function stringListError(value) {
    const list = asList(value);
    if (!list.length || list.some((entry) => typeof entry !== "string" || !entry.trim())) return "必须是非空字符串或非空字符串数组";
    return null;
  }

  // 校验单层（global / 模板 / 供应商）中已填写字段的类型与范围。
  function validateLayer(cfg) {
    const errors = [];
    const add = (field, message) => errors.push({ field, message });
    const int = (field, value, { min = 0, max = Infinity, zero = true } = {}) => {
      if (value === undefined) return;
      const ok = Number.isSafeInteger(value) && value <= max && (value === 0 ? zero : value >= min);
      if (!ok) add(field, max === Infinity ? `必须是${zero ? " 0（不限）或" : ""}至少 ${min} 的整数` : `必须是 ${min}–${max} 的整数`);
    };
    const ratio = (field, value) => {
      if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1)) add(field, "必须大于 0 且不大于 1");
    };
    const text = (field, value) => {
      if (value !== undefined && (typeof value !== "string" || !value.trim())) add(field, "必须是非空字符串");
    };
    if (cfg.enabled !== undefined && typeof cfg.enabled !== "boolean") add("enabled", "必须是布尔值");
    for (const field of BOOLEANS) if (cfg[field] !== undefined && typeof cfg[field] !== "boolean") add(field, "必须是布尔值");
    for (const field of TEXTS) text(field, cfg[field]);
    if (cfg.protocol !== undefined && !PROTOCOLS.includes(cfg.protocol)) add("protocol", "必须是 responses、chat 或 anthropic");
    int("maxMessages", cfg.maxMessages, { min: 0, max: 100000 });
    int("maxRequests", cfg.maxRequests, { min: 0, max: 100000 });
    int("timeoutMs", cfg.timeoutMs, { min: 100 });
    ratio("compactionTargetRatio", cfg.compactionTargetRatio);
    ratio("maxRetainedRatio", cfg.maxRetainedRatio);
    if (cfg.contextWindowPrompt !== undefined && typeof cfg.contextWindowPrompt !== "boolean"
      && (typeof cfg.contextWindowPrompt !== "string" || !cfg.contextWindowPrompt.trim())) add("contextWindowPrompt", "必须是布尔值或非空字符串");
    if (cfg.headers !== undefined) {
      if (!isObj(cfg.headers) || Object.values(cfg.headers).some((v) => typeof v !== "string")) add("headers", "必须是名称到字符串值的对象");
      else if (Object.keys(cfg.headers).some((name) => /^(authorization|x-api-key|api-key)$/i.test(name))) add("headers", "不要在 headers 中放认证信息；认证始终来自 key");
    }
    if (cfg.responses !== undefined) {
      if (!isObj(cfg.responses)) add("responses", "必须是对象");
      else {
        if (cfg.responses.enabled !== undefined && typeof cfg.responses.enabled !== "boolean") add("responses.enabled", "必须是布尔值");
        for (const field of ["timeoutMs", "maxInputChars"]) {
          const value = cfg.responses[field];
          if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) add(`responses.${field}`, "必须是 0（不限）或正整数");
        }
      }
    }
    if (cfg.summary !== undefined) {
      const s = cfg.summary;
      if (!isObj(s)) add("summary", "必须是对象");
      else {
        if (s.enabled !== undefined && typeof s.enabled !== "boolean") add("summary.enabled", "必须是布尔值");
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
    for (const field of ["key", "apiKey"]) if (cfg[field] !== undefined) { const bad = stringListError(cfg[field]); if (bad) add(field, bad); }
    if (cfg.key !== undefined && cfg.apiKey !== undefined
      && JSON.stringify(asList(cfg.key).map((v) => String(v).trim())) !== JSON.stringify(asList(cfg.apiKey).map((v) => String(v).trim()))) add("key", "key 与 apiKey 不一致");
    if (cfg.models !== undefined) {
      const m = cfg.models;
      if (Array.isArray(m)) {
        if (!m.length || m.some((id) => typeof id !== "string" || !id.trim())) add("models", "请至少填写一个模型 ID，且不能有空项");
      } else if (isObj(m)) {
        if (!Object.keys(m).length) add("models", "请至少填写一个模型");
        else for (const [alias, model] of Object.entries(m)) {
          if (!alias.trim()) { add("models", "模型别名不能为空"); break; }
          if (!isObj(model)) { add(`models.${alias}`, "必须是对象"); break; }
        }
      } else add("models", "必须是模型 ID 数组或模型对象");
    }
    return errors;
  }

  const mergedFor = (options, config) => {
    const templates = isObj(options.templates) ? options.templates : {};
    const merged = mergeConfig({}, isObj(options.global) ? options.global : {});
    for (const name of asList(config.templates)) if (isObj(templates[name])) mergeConfig(merged, templates[name]);
    const { templates: _t, ...own } = config;
    return mergeConfig(merged, own);
  };

  // 返回 [{ scope, field, message }]；scope 为 global、template:<名称> 或 provider:<ID>。
  function validateAll(options) {
    const errors = [];
    const add = (scope, field, message) => errors.push({ scope, field, message });
    const layer = (scope, cfg) => { for (const e of validateLayer(cfg)) add(scope, e.field, e.message); };
    if (Object.hasOwn(options, "provider")) add("root", "provider", "顶层 provider 已移除，请迁移到 providers");
    if (options.global !== undefined) { if (!isObj(options.global)) add("global", "", "global 必须是配置对象"); else layer("global", options.global); }
    const templates = options.templates ?? {};
    if (!isObj(templates)) add("root", "templates", "templates 必须是对象");
    else for (const [name, template] of Object.entries(templates)) {
      if (!name.trim()) add(`template:${name}`, "name", "模板 ID 不能为空");
      if (!isObj(template)) add(`template:${name}`, "", "模板必须是配置对象");
      else layer(`template:${name}`, template);
    }
    if (options.providers === undefined) return errors;
    if (!isObj(options.providers)) { add("root", "providers", "providers 必须是对象"); return errors; }
    const entries = Object.entries(options.providers);
    if (entries.length > MAX_PROVIDERS) add("root", "providers", `最多支持 ${MAX_PROVIDERS} 个供应商`);
    const merged = {};
    for (const [id, config] of entries) {
      const scope = `provider:${id}`;
      if (!isObj(config)) { add(scope, "", "供应商必须是配置对象"); continue; }
      if (!ID_RE.test(id)) add(scope, "id", "ID 只能含小写字母、数字、下划线或连字符，且以字母或数字开头");
      const refs = config.templates ?? [];
      if (!Array.isArray(refs) || refs.some((name) => typeof name !== "string" || !isObj(templates) || !Object.hasOwn(templates, name))) {
        add(scope, "templates", "必须引用已定义的模板"); continue;
      }
      merged[id] = mergedFor(options, config);
      if (config.enabled === false) continue;
      layer(scope, config);
    }
    const hasLayerError = (scope, field) => errors.some((e) => e.scope === scope && (e.field === field || e.field.startsWith(`${field}.`)));
    for (const [id, config] of entries) {
      if (!isObj(config) || config.enabled === false || !merged[id]) continue;
      const scope = `provider:${id}`, cfg = merged[id];
      if (cfg.baseURL === undefined && !hasLayerError(scope, "baseURL")) add(scope, "baseURL", "请填写 Base URL");
      if (cfg.key === undefined && cfg.apiKey === undefined) add(scope, "key", "请填写密钥");
      const protocol = cfg.protocol ?? "responses";
      if (PROTOCOLS.includes(protocol)) {
        if (cfg.enableAlphaSearch === true && protocol !== "responses") add(scope, "enableAlphaSearch", "仅支持 responses 上游");
        if (cfg.enableWebSocket === true && protocol !== "responses") add(scope, "enableWebSocket", "仅支持 responses 上游");
        if (cfg.enableSearch === true && !["responses", "anthropic"].includes(protocol)) add(scope, "enableSearch", "仅支持 responses 和 anthropic 上游");
      }
      const summary = cfg.summary;
      if (isObj(summary) && typeof summary.provider === "string" && summary.provider !== id && ID_RE.test(summary.provider) && !hasLayerError(scope, "summary")) {
        const target = options.providers[summary.provider];
        if (!isObj(target) || target.enabled === false) add(scope, "summary.provider", `供应商 ${summary.provider} 不存在或已禁用`);
        else if (merged[summary.provider]?.models === undefined && summary.model === undefined) add(scope, "summary.model", "目标供应商未配置模型列表，请填写摘要模型");
      }
    }
    return errors;
  }

  globalThis.AutocompactLogic = { ID_RE, MAX_PROVIDERS, PROTOCOLS, isObj, clone, mergeConfig, mergedFor, getPath, setPath, renameKey, asList, validateLayer, validateAll };
})();
