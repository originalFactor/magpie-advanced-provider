import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { cleanPresets, generatePresets } from "./generate-presets.mts";

const base = {
  id: "base", name: "基础", description: "每日签到", order: 10, default: true,
  credential: { mode: "token", label: "凭据" }, ui: { hint: "请填写凭据" }
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "checkin-presets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  const registry = join(root, "src/lib/checkin/registry.generated.ts");
  const page = join(root, "src/page/presets.generated.ts");
  function add(name: string, data: unknown) {
    const directory = join(root, "src/presets", name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "preset.json"), JSON.stringify(data));
    writeFileSync(join(directory, "index.ts"), `import { writeFileSync } from "node:fs";
writeFileSync(new URL("loaded", import.meta.url), "");
export default { async run() { return ${JSON.stringify(name)}; } };
`);
    return directory;
  }
  let revision = 0;
  async function generate() {
    generatePresets(root);
    const { presetLoaders, isPresetId } = await import(`${pathToFileURL(registry).href}?v=${++revision}`);
    const context: { CheckinPresets?: unknown } = {};
    runInNewContext(stripTypeScriptTypes(readFileSync(page, "utf8")), context);
    return { presetLoaders, isPresetId, metadata: structuredClone(context.CheckinPresets) };
  }
  return { root, registry, page, add, generate };
}

test("增删预设同步更新注册表和页面，生成与加载注册表均不执行实现", async t => {
  const { add, generate } = fixture(t);
  const first = add(base.id, base);
  assert.deepEqual((await generate()).metadata, [base]);
  const login = {
    ...base, id: "a-login", default: false,
    credential: { mode: "login", label: "账号", hint: "请登录", placeholder: "示例账号" }
  };
  const { default: _, ...metadataWithoutDefault } = base;
  const early = { ...metadataWithoutDefault, id: "z9", order: 1 };
  const selected = add(login.id, login);
  add(early.id, early);
  const { presetLoaders, isPresetId, metadata } = await generate();
  assert.deepEqual(metadata, [early, login, base]);
  assert.deepEqual(Object.keys(presetLoaders), [early.id, login.id, base.id]);
  assert.equal(isPresetId(login.id), true);
  for (const value of ["unknown", "constructor", "__proto__", [login.id], null]) assert.equal(isPresetId(value), false);
  assert.equal(existsSync(join(selected, "loaded")), false);
  writeFileSync(join(selected, "index.js"), stripTypeScriptTypes(readFileSync(join(selected, "index.ts"), "utf8")));
  const preset = await presetLoaders[login.id]();
  assert.equal(await preset.default.run(), login.id);
  assert.equal(existsSync(join(selected, "loaded")), true);
  assert.equal(existsSync(join(first, "loaded")), false);

  rmSync(selected, { recursive: true });
  const after = await generate();
  assert.equal(after.isPresetId(login.id), false);
  assert.deepEqual(Object.keys(after.presetLoaders), [early.id, base.id]);
  assert.deepEqual(after.metadata, [early, base]);
});

test("移除预设只清理对应编译入口，清理生成文件保留预设源码", t => {
  const { root, add, registry, page } = fixture(t);
  const active = add(base.id, base);
  const removed = add("old", { ...base, id: "old", default: false });
  generatePresets(root);
  const output = join(root, "presets");
  for (const id of [base.id, "old"]) {
    mkdirSync(join(output, id), { recursive: true });
    for (const file of ["index.js", "index.d.ts", "other.js"]) writeFileSync(join(output, id, file), "");
  }
  rmSync(removed, { recursive: true });
  generatePresets(root);
  for (const file of ["index.js", "index.d.ts"]) {
    assert.equal(existsSync(join(output, "old", file)), false);
    assert.equal(existsSync(join(output, base.id, file)), true);
  }
  assert.equal(existsSync(join(output, "old/other.js")), true);
  cleanPresets(root);
  assert.equal(existsSync(registry), false);
  assert.equal(existsSync(page), false);
  assert.equal(existsSync(join(active, "index.ts")), true);
  assert.equal(existsSync(join(active, "preset.json")), true);
});

test("重复生成不改动未变化的文件，修改说明只更新页面", t => {
  const { root, registry, page, add } = fixture(t);
  add(base.id, base);
  generatePresets(root);
  for (const file of [registry, page]) utimesSync(file, 1, 1);
  const time = (file: string) => statSync(file).mtimeMs;
  const before = [time(registry), time(page)];
  generatePresets(root);
  assert.deepEqual([time(registry), time(page)], before);
  add(base.id, { ...base, description: "新的说明" });
  generatePresets(root);
  assert.equal(time(registry), before[0]);
  assert.notEqual(time(page), before[1]);
});

test("拒绝无效或缺失的声明和入口", t => {
  const { root, add } = fixture(t);
  const directory = add(base.id, base);
  const manifest = join(directory, "preset.json");
  rmSync(manifest);
  assert.throws(() => generatePresets(root), /preset\.json/);
  writeFileSync(manifest, "{");
  assert.throws(() => generatePresets(root), /preset\.json.*JSON/);
  writeFileSync(manifest, JSON.stringify(base));
  rmSync(join(directory, "index.ts"));
  assert.throws(() => generatePresets(root), /index\.ts/);
});

test("拒绝重复或与目录不符的 id，必须恰有一个默认预设", t => {
  const { root, add } = fixture(t);
  add("another", base);
  assert.throws(() => generatePresets(root), /目录名/);
  add(base.id, base);
  assert.throws(() => generatePresets(root), /重复/);
  add("another", { ...base, id: "another" });
  assert.throws(() => generatePresets(root), /默认预设/);
  add("another", { ...base, id: "another", default: false });
  add(base.id, { ...base, default: undefined });
  assert.throws(() => generatePresets(root), /默认预设/);
});

test("校验声明字段、类型与取值，拒绝透传未知字段", t => {
  const { root, add } = fixture(t);
  const invalid: [unknown, RegExp][] = [
    [[], /必须是对象/],
    [{ ...base, id: "A" }, /id 格式/],
    [{ ...base, id: "a--b" }, /id 格式/],
    [{ ...base, id: "a-" }, /id 格式/],
    [{ ...base, name: "  " }, /\.name/],
    [{ ...base, description: undefined }, /\.description/],
    [{ ...base, order: 1.5 }, /\.order/],
    [{ ...base, order: "1" }, /\.order/],
    [{ ...base, default: 1 }, /\.default/],
    [{ ...base, extra: 1 }, /\.extra/],
    [{ ...base, credential: null }, /\.credential/],
    [{ ...base, credential: { ...base.credential, mode: "cookie" } }, /\.credential\.mode/],
    [{ ...base, credential: { ...base.credential, label: "" } }, /\.credential\.label/],
    [{ ...base, credential: { ...base.credential, placeholder: 1 } }, /\.credential\.placeholder/],
    [{ ...base, credential: { ...base.credential, hint: " " } }, /\.credential\.hint/],
    [{ ...base, credential: { ...base.credential, extra: 1 } }, /\.credential\.extra/],
    [{ ...base, ui: {} }, /\.ui\.hint/],
    [{ ...base, ui: { ...base.ui, extra: true } }, /\.ui\.extra/]
  ];
  for (const [data, error] of invalid) {
    add(base.id, data);
    assert.throws(() => generatePresets(root), error);
  }
});
