// 配置页资源：优先使用 page/editor/ 下的预构建产物（发布包内置，含 manifest.json 源哈希）。
// 源哈希一致时直接使用预构建产物，不需要构建依赖；
// 仓库/GitHub 安装与本地开发没有预构建，或源哈希不匹配时在运行时构建：
// 编辑器 Vue 应用在 Bun 宿主用 Bun.build，Node 宿主回退 esbuild；classic 脚本直接读取源码去类型。
// 运行时构建失败但预构建存在时回退预构建。
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import * as nodeModule from "node:module";
import { fileURLToPath } from "node:url";

export type ClassicPageScript = "logic" | "checkin-cron" | "service-bridge";

export const classicPageScripts: ClassicPageScript[] = ["logic", "checkin-cron", "service-bridge"];

/** 仅用于运行时构建配置页的依赖：源码安装需要它们，发布打包时剥离并由预构建产物替代。 */
export const pageBuildDependencies = [
  "@lucide/vue", "@noble/ciphers", "@noble/hashes", "class-variance-authority", "clsx", "echarts",
  "esbuild", "reka-ui", "tailwind-merge", "vue", "vue-echarts",
];

const sourceRoot = new URL("../page/", import.meta.url);
const prebuiltRoot = new URL("../../page/editor/", import.meta.url);
const editorEntry = fileURLToPath(new URL("editor/main.ts", sourceRoot));
const define = { "process.env.NODE_ENV": '"production"' };

let editorScriptCache: Promise<string> | undefined;
const classicScriptCache: Partial<Record<ClassicPageScript, Promise<string>>> = {};
let bunTranspiler: { transformSync(source: string): string } | undefined;
let prebuiltFreshness: Promise<boolean> | undefined;

async function readPrebuilt(name: string): Promise<string | undefined> {
  try {
    return await readFile(new URL(name, prebuiltRoot), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** 从发布包 manifest 中移除配置页构建依赖声明。 */
export function stripPageBuildDependencies(manifest: { dependencies?: Record<string, string> }): void {
  if (!manifest.dependencies) return;
  for (const name of pageBuildDependencies) delete manifest.dependencies[name];
  if (!Object.keys(manifest.dependencies).length) delete manifest.dependencies;
}

async function editorSourceFiles(dir: URL, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await editorSourceFiles(new URL(`${entry.name}/`, dir), name));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".css")) files.push(name);
  }
  return files;
}

/** 计算配置页源码摘要，与 page/editor/manifest.json 中的 hash 比对。 */
export async function pageSourceHash(): Promise<string> {
  const hash = createHash("sha256");
  const editorDir = new URL("editor/", sourceRoot);
  for (const name of (await editorSourceFiles(editorDir)).sort()) {
    hash.update(`editor/${name}\0${await readFile(new URL(name, editorDir), "utf8")}\0`);
  }
  for (const name of classicPageScripts) {
    hash.update(`classic/${name}\0${await readFile(new URL(`${name}.ts`, sourceRoot), "utf8")}\0`);
  }
  hash.update(await readFile(new URL("./compaction-prompts.ts", import.meta.url)));
  hash.update(await readFile(new URL("./config-migration.ts", import.meta.url)));
  return hash.digest("hex");
}

function prebuiltFresh(): Promise<boolean> {
  return prebuiltFreshness ??= (async () => {
    try {
      const manifest = JSON.parse((await readPrebuilt("manifest.json")) ?? "null") as { hash?: unknown } | null;
      return typeof manifest?.hash === "string" && manifest.hash === await pageSourceHash();
    } catch {
      return false;
    }
  })();
}

// Magpie 在沙箱 iframe（不透明源）中打开配置页，静态资源不返回 CORS 头：模块脚本会被拦截，
// 因此产物是经典脚本 IIFE，由 index.html 以 `<script defer>` 加载。
export async function buildEditorScript(): Promise<string> {
  const buildBun = globalThis.Bun?.build;
  if (buildBun) {
    const result = await buildBun({
      entrypoints: [editorEntry],
      target: "browser",
      format: "iife",
      minify: true,
      define,
      write: false,
    });
    const output = result.outputs[0];
    if (!result.success || !output) throw new Error("配置页构建失败");
    return await output.text();
  }
  // esbuild 只在 Node 回退路径加载，避免 Bun 宿主或未请求页面时承担模块开销。
  const { build: esbuildBuild } = await import("esbuild");
  const result = await esbuildBuild({
    entryPoints: [editorEntry],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    minify: true,
    define,
    write: false,
    logLevel: "silent",
  });
  const output = result.outputFiles?.[0];
  if (!output) throw new Error("配置页构建失败");
  return output.text;
}

function stripTypes(source: string): string {
  const Transpiler = globalThis.Bun?.Transpiler;
  if (Transpiler) {
    bunTranspiler ??= new Transpiler({ loader: "ts", target: "browser" });
    return bunTranspiler.transformSync(source);
  }
  return nodeModule.stripTypeScriptTypes(source);
}

export async function buildClassicScript(name: ClassicPageScript): Promise<string> {
  return stripTypes(await readFile(new URL(`${name}.ts`, sourceRoot), "utf8"));
}

export function editorScript(): Promise<string> {
  if (!editorScriptCache) {
    const loading = (async () => {
      const prebuilt = await readPrebuilt("app.js");
      if (prebuilt !== undefined && await prebuiltFresh()) return prebuilt;
      try {
        return await buildEditorScript();
      } catch (error) {
        if (prebuilt === undefined) throw error;
        console.warn(`[advanced-provider] 配置页运行时构建失败，改用预构建产物：${error instanceof Error ? error.message : String(error)}`);
        return prebuilt;
      }
    })();
    editorScriptCache = loading;
    void loading.catch(() => { if (editorScriptCache === loading) editorScriptCache = undefined; });
  }
  return editorScriptCache;
}

export function classicScript(name: ClassicPageScript): Promise<string> {
  const cached = classicScriptCache[name];
  if (cached) return cached;
  const loading = (async () => {
    const prebuilt = await readPrebuilt(`${name}.js`);
    if (prebuilt !== undefined && await prebuiltFresh()) return prebuilt;
    return buildClassicScript(name);
  })();
  classicScriptCache[name] = loading;
  void loading.catch(() => { if (classicScriptCache[name] === loading) delete classicScriptCache[name]; });
  return loading;
}
