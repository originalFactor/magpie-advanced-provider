// 拉取 pi catalog，裁剪为配置页补全所需的字段，写入 page/catalog.js。
// 配置页运行在 connect-src 'none' 的沙箱里不能联网，所以用 <script> 加载这份快照。
// 用法：node scripts/update-catalog.js [输出路径]
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import "../page/presets.generated.js";
import "../page/logic.js";

const { CATALOG_URL } = globalThis.AutocompactLogic;
const out = process.argv[2] ?? fileURLToPath(new URL("../page/catalog.js", import.meta.url));

const response = await fetch(CATALOG_URL, { redirect: "error", signal: AbortSignal.timeout(30000) });
if (!response.ok) throw new Error(`catalog 请求失败：HTTP ${response.status}`);
const catalog: PiCatalogData = await response.json();
if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) throw new Error("catalog 格式无效");

// 只保留 findCatalogModel / catalogMetadata 读取的字段。
const data: PiCatalogData = {};
let count = 0;
for (const [provider, models] of Object.entries(catalog).sort(([a], [b]) => a.localeCompare(b))) {
  if (!models || typeof models !== "object") continue;
  for (const [id, m] of Object.entries(models).sort(([a], [b]) => a.localeCompare(b))) {
    if (!m || typeof m !== "object" || (m.type && m.type !== "chat")) continue;
    const slim: PiCatalogModel = { provider, name: m.name, baseUrl: m.baseUrl, reasoning: m.reasoning === true, input: m.input, contextWindow: m.contextWindow, maxTokens: m.maxTokens };
    if (m.cost) slim.cost = { input: m.cost.input, output: m.cost.output, cacheRead: m.cost.cacheRead, cacheWrite: m.cost.cacheWrite };
    if (m.thinkingLevelMap) slim.thinkingLevelMap = m.thinkingLevelMap;
    if (m.compat?.supportsTemperature !== undefined) slim.compat = { supportsTemperature: m.compat.supportsTemperature };
    (data[provider] ??= {})[id] = Object.fromEntries(Object.entries(slim).filter(([, v]) => v !== undefined));
    count++;
  }
}
if (!count) throw new Error("catalog 中没有可用的 chat 模型");

const generatedAt = new Date().toISOString().slice(0, 10);
writeFileSync(out, `// 由 scripts/update-catalog.js 生成，请勿手动编辑。来源：${CATALOG_URL}\nglobalThis.PiCatalog = ${JSON.stringify({ generatedAt, data })};\n`);
console.log(`已写入 ${out}：${Object.keys(data).length} 个供应商，${count} 个模型，日期 ${generatedAt}`);
