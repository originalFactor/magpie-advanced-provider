export const configVersion = 1;

export class ConfigMigrationError extends Error {}

type Options = Record<string, unknown>;

// 服务启动、保存和页面导入共用迁移路径。调用方负责校验迁移后的业务字段。
export function migrateOptions(input: Options): Options {
  const version = Object.hasOwn(input, "version") ? input.version : 0;
  if (version === configVersion) {
    if (Object.hasOwn(input, "global")) throw new ConfigMigrationError("版本 1 请将 global 拆分为默认模板和顶层设置");
    return input;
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
  return options;
}
