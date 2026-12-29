import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CustomScript } from "./provider-config.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const AsyncFunction: new (name: string, body: string) => (ctx: unknown) => unknown = Object.getPrototypeOf(async function () {}).constructor;
let uploadSequence = 0;

export async function loadScript<T>(script: CustomScript): Promise<(ctx: T) => unknown> {
  if (script.type === "code") return new AsyncFunction("ctx", '"use strict";\n' + script.source);
  const specifier = script.type === "upload"
    ? "data:text/javascript;base64," + Buffer.from(script.source, "utf8").toString("base64") + "#script-" + ++uploadSequence
    : pathToFileURL(resolve(PACKAGE_ROOT, script.source.trim())).href;
  const module = await import(specifier);
  if (typeof module.default !== "function") throw new Error("模块必须默认导出函数");
  return module.default;
}
