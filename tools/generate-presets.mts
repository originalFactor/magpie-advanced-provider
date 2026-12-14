// 编译前只读声明，预设实现由服务端按需加载。
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { PresetMetadata } from "../src/lib/checkin/types.js";

const presetId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const registryPath = "src/lib/checkin/registry.generated.ts";
const pagePath = "src/page/presets.generated.ts";

function checkObject(value: unknown, path: string, fields: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} 必须是对象`);
  for (const key of Object.keys(value)) {
    if (!fields.includes(key)) throw new Error(`${path}.${key} 是未知字段`);
  }
}

function checkText(value: unknown, path: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${path} 必须是非空字符串`);
}

function checkMetadata(data: unknown, file: string): asserts data is PresetMetadata {
  checkObject(data, file, ["id", "name", "description", "order", "default", "credential", "ui"]);
  checkText(data.id, `${file}.id`);
  if (!presetId.test(data.id)) throw new Error(`${file}.id 格式无效：${data.id}`);
  checkText(data.name, `${file}.name`);
  checkText(data.description, `${file}.description`);
  if (!Number.isSafeInteger(data.order)) throw new Error(`${file}.order 必须是安全整数`);
  if (data.default !== undefined && typeof data.default !== "boolean") throw new Error(`${file}.default 必须是布尔值`);

  const { credential, ui } = data;
  checkObject(credential, `${file}.credential`, ["mode", "label", "placeholder", "hint"]);
  if (credential.mode !== "token" && credential.mode !== "login") throw new Error(`${file}.credential.mode 必须是 token 或 login`);
  checkText(credential.label, `${file}.credential.label`);
  if (credential.placeholder !== undefined) checkText(credential.placeholder, `${file}.credential.placeholder`);
  if (credential.hint !== undefined) checkText(credential.hint, `${file}.credential.hint`);
  checkObject(ui, `${file}.ui`, ["hint"]);
  checkText(ui.hint, `${file}.ui.hint`);
}

function readPresets(directory: string) {
  const directories = new Map<string, string>();
  const presets: PresetMetadata[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(directory, entry.name, "preset.json");
    const text = readFileSync(file, "utf8");
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (cause) {
      throw new Error(`${file} 不是有效的 JSON`, { cause });
    }
    checkMetadata(data, file);
    const index = join(directory, entry.name, "index.ts");
    if (!statSync(index, { throwIfNoEntry: false })?.isFile()) throw new Error(`缺少预设入口：${index}`);
    if (directories.has(data.id)) throw new Error(`预设 id 重复：${data.id}（${directories.get(data.id)}、${entry.name}）`);
    directories.set(data.id, entry.name);
    presets.push(data);
  }
  for (const [id, name] of directories) {
    if (id !== name) throw new Error(`预设 id ${id} 与目录名 ${name} 不一致`);
  }
  if (presets.filter(preset => preset.default).length !== 1) throw new Error("必须有且仅有一个默认预设（default: true）");
  return presets.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const banner = "// 由 tools/generate-presets.mts 生成，请勿手动编辑。\n";

function writeGenerated(file: string, source: string) {
  const content = banner + source;
  if (statSync(file, { throwIfNoEntry: false }) && readFileSync(file, "utf8") === content) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

// tsc 不会清理已删除源码的旧产物；只移除预设入口，保留同目录的其他文件。
function removeStaleEntries(root: string) {
  const output = join(root, "presets");
  if (!lstatSync(output, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of readdirSync(output, { withFileTypes: true })) {
    if (!entry.isDirectory() || !presetId.test(entry.name)) continue;
    if (existsSync(join(root, "src/presets", entry.name))) continue;
    for (const name of ["index.js", "index.d.ts"]) {
      const file = join(output, entry.name, name);
      if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) rmSync(file);
    }
  }
}

export function cleanPresets(root: string) {
  for (const file of [registryPath, pagePath]) rmSync(join(root, file), { force: true });
}

export function generatePresets(root: string) {
  const presets = readPresets(join(root, "src/presets"));
  removeStaleEntries(root);
  const loaders = presets.map(({ id }) => `  "${id}": () => import("../../presets/${id}/index.js"),`);
  writeGenerated(join(root, registryPath), `import type { CheckinPreset } from "./sdk.js";

export const presetLoaders = {
${loaders.join("\n")}
} satisfies Record<string, () => Promise<{ default: CheckinPreset }>>;

export type PresetId = keyof typeof presetLoaders;

export function isPresetId(value: unknown): value is PresetId {
  return typeof value === "string" && Object.hasOwn(presetLoaders, value);
}
`);
  writeGenerated(join(root, pagePath), `declare var CheckinPresets: readonly import("../lib/checkin/types.js").PresetMetadata[];
globalThis.CheckinPresets = ${JSON.stringify(presets, null, 2)};
`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--clean")) cleanPresets(process.cwd());
  else generatePresets(process.cwd());
}
