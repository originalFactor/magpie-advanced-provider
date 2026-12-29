export const configVersion = 3;

export class ConfigMigrationError extends Error {}

type Options = Record<string, unknown>;

// 服务启动、保存和页面导入共用迁移路径。调用方负责校验迁移后的业务字段。
export function migrateOptions(input: Options): Options {
  const options = migrateVersion(input);
  const routing = options.takeoverRouting as Options | undefined;
  if (!routing || (!Object.hasOwn(routing, "headers") && !Object.hasOwn(routing, "body"))) return options;
  const defaults = options.defaultTemplate === undefined ? {} : options.defaultTemplate;
  if (!defaults || typeof defaults !== "object" || Array.isArray(defaults)) throw new ConfigMigrationError("defaultTemplate 必须是对象");
  const gateway = (defaults as Options).gateway;
  if (gateway !== undefined && (!gateway || typeof gateway !== "object" || Array.isArray(gateway))) {
    throw new ConfigMigrationError("defaultTemplate.gateway 必须是对象");
  }
  const moved: Options = { ...(gateway as Options) };
  const remaining = { ...routing };
  for (const key of ["headers", "body"]) {
    if (!Object.hasOwn(routing, key)) continue;
    if (Object.hasOwn(moved, key)) throw new ConfigMigrationError(`配置迁移冲突，请统一 takeoverRouting.${key} 和 defaultTemplate.gateway.${key}`);
    moved[key] = routing[key];
    delete remaining[key];
  }
  return { ...options, takeoverRouting: remaining, defaultTemplate: { ...defaults, gateway: moved } };
}

function migrateVersion(input: Options): Options {
  const version = Object.hasOwn(input, "version") ? input.version : 0;
  if (version === 1 || version === 2 || version === configVersion) {
    if (Object.hasOwn(input, "global")) throw new ConfigMigrationError("请将 global 拆分为默认模板和顶层设置");
    return version === configVersion ? input : migrateLayers(input, version);
  }
  if (version !== 0) throw new ConfigMigrationError("配置版本无效或高于当前支持的版本");
  const { global = {}, ...rest } = input;
  if (!global || typeof global !== "object" || Array.isArray(global)) throw new ConfigMigrationError("global 必须是配置对象");
  const { telegramAccounts, takeoverRouting, ...defaults } = global as Options;
  const options: Options = { ...rest, version: configVersion };
  const moved = { telegramAccounts, takeoverRouting, defaultTemplate: Object.keys(defaults).length ? defaults : undefined };
  for (const [key, value] of Object.entries(moved)) {
    if (value === undefined) continue;
    if (Object.hasOwn(rest, key)) throw new ConfigMigrationError("配置迁移冲突：新旧配置中均有 " + key);
    options[key] = value;
  }
  return migrateLayers(options, 0);
}

function migrateLayers(input: Options, version: number): Options {
  const options = structuredClone(input);
  options.version = configVersion;
  const legacySearch = new Map<Options, { alpha: boolean; search: unknown }>();
  function migrateLayer(layer: unknown) {
    if (!layer || typeof layer !== "object") return;
    const config = layer as Options;
    if (Object.hasOwn(config, "enableAlphaSearch")) {
      if (typeof config.enableAlphaSearch !== "boolean") throw new ConfigMigrationError("enableAlphaSearch 必须是布尔值");
      legacySearch.set(config, { alpha: config.enableAlphaSearch, search: config.enableSearch });
      if (config.enableAlphaSearch || config.enableSearch === undefined) config.enableSearch = config.enableAlphaSearch;
      delete config.enableAlphaSearch;
    }
    if (version >= 2 || !Object.hasOwn(config, "catalogCacheHours")) return;
    if (Object.hasOwn(options, "catalogCacheHours") && options.catalogCacheHours !== config.catalogCacheHours) {
      throw new ConfigMigrationError("配置迁移冲突：请将各处的 catalogCacheHours 统一为一个值");
    }
    options.catalogCacheHours = config.catalogCacheHours;
    delete config.catalogCacheHours;
  }
  migrateLayer(options.defaultTemplate);
  for (const group of [options.templates, options.providers]) {
    if (group && typeof group === "object") for (const layer of Object.values(group)) migrateLayer(layer);
  }
  // 旧开关各自继承后取并集，仅在合并改变有效值时给供应商补覆盖值。
  if (legacySearch.size) {
    const templates = options.templates as Record<string, Options> | undefined;
    for (const provider of Object.values((options.providers ?? {}) as Record<string, Options>)) {
      if (!provider || typeof provider !== "object") continue;
      const refs = Array.isArray(provider.templates) ? provider.templates : [];
      const layers = [options.defaultTemplate, ...refs.map(name => templates?.[name]), provider] as Options[];
      let alpha = false, search = false, merged = false;
      for (const layer of layers) {
        if (!layer) continue;
        const old = legacySearch.get(layer);
        if (old) alpha = old.alpha;
        const value = old ? old.search : layer.enableSearch;
        if (value !== undefined) search = value === true;
        if (layer.enableSearch !== undefined) merged = layer.enableSearch === true;
      }
      if ((alpha || search) !== merged) provider.enableSearch = alpha || search;
    }
  }
  return options;
}
