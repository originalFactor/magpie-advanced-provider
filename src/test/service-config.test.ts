import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServiceState, readOptions } from "../lib/service-config.ts";
import { exportProviderOptions } from "../lib/config-export.ts";
import { configurations, type ProviderOptions } from "../lib/provider-runtime.ts";
import { providerBaseURLs, providerStateDir } from "../lib/provider-config.ts";
import { SessionStore, hash, writePrivateFile } from "../lib/session-store.ts";
import { TelegramLogins } from "../lib/telegram/login.ts";

const registry = { apiId: 1, apiHash: "a".repeat(32), accounts: ["one"] };
async function saveRotation(options: ProviderOptions, providerId: string, credential: string, refreshToken: string) {
  const provider = configurations(options).find(({ id }) => id === providerId)!;
  const baseURL = providerBaseURLs(provider)[0];
  const stateDir = providerStateDir(provider);
  const namespace = hash(JSON.stringify([providerId, baseURL, "xingchi"]));
  const id = hash(JSON.stringify({ accessToken: "", refreshToken: credential.trim() }));
  const store = new SessionStore(join(stateDir, "checkin"));
  await store.start();
  await store.put(namespace, "panel-auth", id, { accessToken: "private-access", refreshToken });
}

test("启动迁移旧配置，保留模板引用和服务设置，重启时跳过当前版本", async t => {
  const parent = await mkdtemp(join(tmpdir(), "config-migration-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const directory = join(parent, "private");
  await readOptions(directory);
  const path = join(directory, "options.json");
  const takeoverRouting = { enabled: false, order: ["main"] };
  const defaults = { maxMessages: 80, headers: { "x-default": "shared" } };
  const layers = {
    templates: { defaultTemplate: { maxMessages: 50 } },
    providers: { main: { enabled: false, templates: ["defaultTemplate"] }, other: { enabled: false } },
    pageEntryOrder: { providers: ["other", "main"] },
  };
  await writePrivateFile(path, JSON.stringify({ global: { ...defaults, telegramAccounts: registry, takeoverRouting }, ...layers }));
  const state = await createServiceState(directory, new TelegramLogins());
  const expected = { version: 1, telegramAccounts: registry, takeoverRouting, defaultTemplate: defaults, ...layers };
  try {
    assert.deepEqual(state.current.options, expected);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), expected);
    assert.deepEqual(configurations(state.current.options).map(c => c.maxMessages), [50, 80]);
    await assert.rejects(state.save({ version: 2 }, state.current.revision), /校验失败/);
  } finally { await state.close(); }
  const compact = JSON.stringify(expected);
  await writePrivateFile(path, compact);
  assert.deepEqual(await readOptions(directory), expected);
  assert.equal(await readFile(path, "utf8"), compact);
});

test("迁移拒绝未知版本、字段冲突和无效配置，保留原文件", async t => {
  const parent = await mkdtemp(join(tmpdir(), "config-invalid-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const directory = join(parent, "private");
  await readOptions(directory);
  const path = join(directory, "options.json");
  for (const value of [{ version: 2 }, { version: "1" }, { version: null }, { version: 1, global: {} },
    { global: { maxMessages: 10 }, defaultTemplate: {} }, { global: { checkinCron: "invalid" } }]) {
    const raw = JSON.stringify(value);
    await writePrivateFile(path, raw);
    await assert.rejects(readOptions(directory));
    assert.equal(await readFile(path, "utf8"), raw);
  }
});

test("private state saves layered JSON, detects conflicts and reloads without pagePort", async t => {
  const parent = await mkdtemp(join(tmpdir(), "service-config-"));
  const directory = join(parent, "private");
  t.after(() => rm(parent, { recursive: true, force: true }));
  let configured: unknown;
  const logins = new TelegramLogins();
  const configure = logins.configure.bind(logins);
  logins.configure = value => { configured = value; configure(value); };
  const state = await createServiceState(directory, logins);
  const original = state.current.revision;
  const empty: ProviderOptions = { version: 1, providers: {} };
  assert.deepEqual(state.current.options, empty);
  const input = { pagePort: 37462, global: { telegramAccounts: registry }, providers: {} };
  const results = await Promise.allSettled([state.save(input, original), state.save({}, original)]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  assert.notEqual(state.current.revision, original);
  assert.deepEqual(JSON.parse(await readFile(join(directory, "options.json"), "utf8")), { version: 1, telegramAccounts: registry, providers: {} });
  assert.deepEqual(await readOptions(directory), state.current.options);
  const revision = state.current.revision, runtime = state.current.runtime;
  await assert.rejects(state.save({ providers: { broken: {} } }, revision), /校验失败/);
  await assert.rejects(state.save({ providers: { broken: { key: "fake", baseURL: "https://example.test/v1", models: ["m"], summary: { provider: "missing" } } } }, revision), /校验失败/);
  assert.equal(state.current.revision, revision);
  assert.equal(state.current.runtime, runtime);
  assert.deepEqual(state.current.options.telegramAccounts, registry);
  assert.deepEqual(configured, registry);
  const next = await state.save({ providers: {} }, revision);
  assert.notEqual(next.revision, revision);
  await state.close();
  const restart = await createServiceState(directory, new TelegramLogins());
  assert.deepEqual(restart.current.options, empty);
  assert.notEqual(restart.current.revision, next.revision);
  await restart.close();
});

test("export uses saved panel-auth refresh records without exposing access tokens", async t => {
  const parent = await mkdtemp(join(tmpdir(), "config-export-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const credential = JSON.stringify({ access_token: "private-config-access", new_api_refresh: "seed-refresh" });
  const stateDir = join(parent, "provider-state");
  const options: ProviderOptions = { providers: { main: {
    enabled: true, baseURL: "https://example.test/v1", models: ["m"], stateDir,
    key: { key: "upstream-key", cred: credential }, checkin: { type: "preset", preset: "xingchi" },
  } } };
  await saveRotation(options, "main", credential, "rotated-refresh");
  const exported = await exportProviderOptions(options);
  assert.deepEqual(exported.warnings, []);
  assert.deepEqual(exported.options.providers?.main.key, {
    key: "upstream-key", cred: JSON.stringify({ access_token: "private-config-access", new_api_refresh: "rotated-refresh" }),
  });
  assert.doesNotMatch(JSON.stringify(exported), /private-access/);
  assert.match(JSON.stringify(options), /seed-refresh/, "export leaves saved options unchanged");
});

test("export ignores missing and stale check-in identities", async t => {
  const parent = await mkdtemp(join(tmpdir(), "config-export-stale-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const options: ProviderOptions = { providers: { main: {
    baseURL: "https://example.test/v1", models: ["m"], stateDir: join(parent, "state"),
    key: { key: "upstream-key", cred: "seed" }, checkin: { type: "preset", preset: "xingchi" },
  } } };
  const empty = await exportProviderOptions(options);
  assert.deepEqual(empty.options, options);
  assert.deepEqual(empty.warnings, []);
  await saveRotation(options, "main", "old-seed", "rotated");
  assert.deepEqual((await exportProviderOptions(options)).options, options);
});


test("runtime saves preserve registration identity while ordered public registrations rotate it", async t => {
  const parent = await mkdtemp(join(tmpdir(), "service-registration-")), directory = join(parent, "private");
  const state = await createServiceState(directory, new TelegramLogins());
  t.after(async () => { await state.close(); await rm(parent, { recursive: true, force: true }); });
  const options: ProviderOptions = { global: { advancedAutoCheckin: "legacy" }, templates: { old: { advancedAutoCheckin: true } }, providers: { a: {
    baseURL: "https://example.test/v1", key: [{ id: "stable", key: "secret-one", cred: "credential-one" }],
    advancedAutoCheckin: false, models: { m: { headers: { "x-secret": "header-one" } } },
  } } };
  const save = (input: ProviderOptions) => state.save(input, state.current.revision);
  assert.equal((await save(options)).registrationChanged, true);
  const registration = state.current.registrationRevision;
  const runtimeOnly = structuredClone(options);
  Object.assign(runtimeOnly.providers!.a, { baseURL: "https://other.test/v1", balance: false, maxMessages: 10,
    key: [{ id: "stable", key: "secret-two", cred: "credential-two" }], checkin: { type: "code", source: 'return { outcome: "done" };' } });
  runtimeOnly.providers!.a.models.m.headers["x-secret"] = "header-two";
  const saved = await save(runtimeOnly);
  assert.equal(saved.registrationChanged, false);
  assert.equal(state.current.registrationRevision, registration);
  assert.equal(Object.hasOwn(saved, "registrationShape"), false);
  assert.equal(Object.hasOwn(saved.options.defaultTemplate!, "advancedAutoCheckin"), false);
  assert.equal(Object.hasOwn(saved.options.templates!.old, "advancedAutoCheckin"), false);
  assert.equal(Object.hasOwn(saved.options.providers!.a, "advancedAutoCheckin"), false);
  assert.equal(options.global!.advancedAutoCheckin, "legacy", "import does not mutate caller");
  for (const change of [
    (p: ProviderOptions) => { p.providers!.a.name = "Renamed"; },
    (p: ProviderOptions) => { p.providers!.a.models.m.headers = {}; },
    (p: ProviderOptions) => { p.providers!.a.models.m.reasoning = true; },
    (p: ProviderOptions) => { p.providers!.a.key = [{ id: "other", key: "secret-two" }]; },
    (p: ProviderOptions) => { p.providers!.a.protocol = "chat"; },
  ]) {
    const next = structuredClone(state.current.options), previous = state.current.registrationRevision;
    change(next);
    assert.equal((await save(next)).registrationChanged, true);
    assert.notEqual(state.current.registrationRevision, previous);
  }
  const implicit = structuredClone(state.current.options);
  implicit.providers!.a.key = ["first-secret", "second-secret"];
  await save(implicit);
  implicit.providers!.a.key.reverse();
  assert.equal((await save(implicit)).registrationChanged, true, "implicit positional accounts cannot silently swap identity");
});

test("invalid private input remains unchanged and safe errors redact content", async t => {
  const parent = await mkdtemp(join(tmpdir(), "service-config-bad-"));
  const directory = join(parent, "private");
  t.after(() => rm(parent, { recursive: true, force: true }));
  await readOptions(directory);
  for (const text of ["{secret-invalid", "null", "[]", '{"providers":{"a":{"key":"secret"}}}']) {
    await writeFile(join(directory, "options.json"), text);
    await assert.rejects(readOptions(directory), error => error instanceof Error && error.message.includes(directory) && !error.message.includes("secret"));
    assert.equal(await readFile(join(directory, "options.json"), "utf8"), text);
  }
  await rm(join(directory, "options.json"));
  await mkdir(join(directory, "options.json"));
  await assert.rejects(readOptions(directory));
});

test("precommit I/O failure keeps runtime and version, then queue recovers", async t => {
  const parent = await mkdtemp(join(tmpdir(), "service-config-io-"));
  const directory = join(parent, "private");
  t.after(() => rm(parent, { recursive: true, force: true }));
  const state = await createServiceState(directory, new TelegramLogins());
  const snapshot = state.current;
  await mkdir(join(directory, "options.json"));
  await assert.rejects(state.save({ providers: {} }, snapshot.revision), /保存失败/);
  assert.equal(state.current, snapshot);
  await rm(join(directory, "options.json"), { recursive: true });
  await state.save({ providers: {} }, snapshot.revision);
  await state.close();
});
