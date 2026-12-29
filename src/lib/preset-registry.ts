import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const presetId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function checkObject(value: unknown, path: string, fields: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} 必须是对象`);
  for (const key of Object.keys(value)) {
    if (!fields.includes(key)) throw new Error(`${path}.${key} 是未知字段`);
  }
}

export function checkText(value: unknown, path: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${path} 必须是非空字符串`);
}

export function checkMetadataFields(data: unknown, file: string, fields: string[]): asserts data is Record<string, unknown> {
  checkObject(data, file, ["id", "name", "order", "default", "baseURLs", ...fields]);
  checkText(data.id, `${file}.id`);
  if (!presetId.test(data.id)) throw new Error(`${file}.id 格式无效：${data.id}`);
  checkText(data.name, `${file}.name`);
  if (!Number.isSafeInteger(data.order)) throw new Error(`${file}.order 必须是安全整数`);
  if (data.default !== undefined && typeof data.default !== "boolean") throw new Error(`${file}.default 必须是布尔值`);
  if (data.baseURLs !== undefined) {
    if (!Array.isArray(data.baseURLs) || !data.baseURLs.length) throw new Error(`${file}.baseURLs 必须是非空数组`);
    data.baseURLs = data.baseURLs.map(base => {
      checkText(base, `${file}.baseURLs`);
      const url = URL.parse(base);
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error(`${file}.baseURLs 地址无效`);
      return url.href.replace(/\/+$/, "");
    });
  }
}

interface Metadata { id: string; order: number }
interface RegisteredPreset<M, P> {
  metadata: M;
  load(): Promise<P>;
}

type Validator<M> = (data: unknown, file: string) => asserts data is M;

function readPreset<M extends Metadata, P>(directory: string, name: string, checkMetadata: Validator<M>): RegisteredPreset<M, P> {
  const file = join(directory, name, "preset.json");
  const text = readFileSync(file, "utf8");
  let metadata: unknown;
  try { metadata = JSON.parse(text); }
  catch { throw new Error(`${file} 不是有效的 JSON`); }
  checkMetadata(metadata, file);
  if (metadata.id !== name) throw new Error(`预设 id 与目录名 ${name} 不一致`);
  const entry = join(directory, name, "index.ts");
  if (!lstatSync(entry, { throwIfNoEntry: false })?.isFile()) throw new Error(`缺少预设入口：${entry}`);
  let loaded: P;
  return { metadata, async load() {
    if (loaded) return loaded;
    // The installed preset directory determines the module at runtime.
    const { default: preset } = await import(pathToFileURL(entry).href);
    if (typeof preset?.run !== "function") throw new Error(`预设 ${name} 缺少 run 方法`);
    loaded = preset;
    return loaded;
  } };
}

// Discover trusted local packages once per host. Never resolve a path from a configured ID.
export function discoverPackages<M extends Metadata, P>(directory: string, kind: string, validate: Validator<M>): ReadonlyMap<string, RegisteredPreset<M, P>> {
  const entries: RegisteredPreset<M, P>[] = [];
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return new Map();
  for (const dir of readdirSync(directory, { withFileTypes: true })) {
    if (!dir.isDirectory() || !presetId.test(dir.name)) continue;
    try { entries.push(readPreset<M, P>(directory, dir.name, validate)); }
    catch (error) { console.warn(`跳过${kind}预设 ${dir.name}：${(error as Error).message}`); }
  }
  entries.sort(({ metadata: a }, { metadata: b }) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return new Map(entries.map(entry => [entry.metadata.id, entry]));
}
