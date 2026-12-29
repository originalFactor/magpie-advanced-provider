import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { discoverBalancePresets } from "../lib/balance/registry.ts";
import { discoverPresets } from "../lib/checkin/registry.ts";

const base = {
  id: "base", name: "基础", description: "每日签到", order: 10, default: true,
  credential: { mode: "token", label: "凭据" }, ui: { hint: "请填写凭据" }
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "checkin-presets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  function add(name: string, data: unknown) {
    const directory = join(root, name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "preset.json"), JSON.stringify(data));
    writeFileSync(join(directory, "index.ts"), `import { writeFileSync } from "node:fs";
writeFileSync(new URL("loaded", import.meta.url), "");
const message: string = ${JSON.stringify(name)};
export default { async run() { return { outcome: "done", message }; } };`);
    return directory;
  }
  return { root, add };
}

test("安装、更新和移除预设不依赖编译，发现时不执行入口", async t => {
  const { root, add } = fixture(t);
  assert.equal(discoverPresets(join(root, "missing")).size, 0);
  assert.equal(discoverPresets(root).size, 0);
  const first = add(base.id, base);
  const login = { ...base, id: "a-login", default: false, telegram: true,
    baseURLs: ["https://example.test/v1/"], credential: { mode: "login", label: "账号", scope: "account", validateLogin: true } };
  const selected = add(login.id, login);
  add("early", { ...base, id: "early", order: 1, default: false });
  const registry = discoverPresets(root);
  assert.deepEqual([...registry.keys()], ["early", login.id, base.id]);
  assert.deepEqual(registry.get(login.id).metadata, { ...login, baseURLs: ["https://example.test/v1"] });
  for (const value of ["unknown", "constructor", "__proto__", "../base"]) assert.equal(registry.has(value), false);
  assert.equal(existsSync(join(selected, "loaded")), false);
  await registry.get(login.id).load();
  assert.equal(existsSync(join(selected, "loaded")), true);
  assert.equal(existsSync(join(first, "loaded")), false);
  rmSync(selected, { recursive: true });
  add(base.id, { ...base, description: "新说明", default: false });
  const updated = discoverPresets(root);
  assert.equal(updated.has(login.id), false);
  assert.equal(updated.get(base.id).metadata.description, "新说明");
});

test("损坏的声明或缺失的入口不影响其他预设，入口导出在加载时检查", async t => {
  const { root, add } = fixture(t);
  t.mock.method(console, "warn", () => {});
  const first = add(base.id, base);
  writeFileSync(join(first, "index.ts"), "export default {}; ");
  add("mismatch", base);
  const broken = add("broken", { ...base, id: "broken" });
  writeFileSync(join(broken, "preset.json"), "{");
  const missing = add("missing", { ...base, id: "missing" });
  rmSync(join(missing, "index.ts"));
  writeFileSync(join(missing, "index.js"), "export default { run() {} };");
  const registry = discoverPresets(root);
  assert.deepEqual([...registry.keys()], [base.id]);
  await assert.rejects(registry.get(base.id).load(), /run/);
});

test("校验声明字段、类型与取值，拒绝透传未知字段", t => {
  const { root, add } = fixture(t);
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => warnings.push(message));
  const invalid: [unknown, RegExp][] = [
    [{ ...base, baseURLs: ["file:///tmp"] }, /baseURLs/],
    [{ ...base, telegram: "true" }, /telegram/],
    [{ ...base, credential: { ...base.credential, scope: "unknown" } }, /scope/],
    [{ ...base, credential: { ...base.credential, validateLogin: true } }, /validateLogin/],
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
    assert.equal(discoverPresets(root).size, 0);
    assert.match(warnings.pop(), error);
  }
});

test("余额预设按声明注册，保留名和无效凭据策略不会覆盖可用预设", async t => {
  const { root, add } = fixture(t);
  t.mock.method(console, "warn", () => {});
  const wallet = { id: "wallet", name: "余额", order: 10, fallbackToApiKey: true, summary: "查询余额", hint: "使用 API key" };
  const directory = add(wallet.id, wallet);
  writeFileSync(join(directory, "index.ts"), "export default { async run() { return 7.5; } };");
  for (const id of ["none", "custom"]) add(id, { ...wallet, id });
  add("bad", { ...wallet, id: "bad", fallbackToApiKey: "false" });
  const catalog = discoverBalancePresets(root);
  assert.deepEqual([...catalog.keys()], ["wallet"]);
  const preset = await catalog.get("wallet").load();
  assert.equal(await preset.run({ id: "test", baseURL: "https://example.test/", key: "test-key", headers: new Headers(),
    signal: new AbortController().signal, fetch, options: {}, useWafer: false }), 7.5);
});
