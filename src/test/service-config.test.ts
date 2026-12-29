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
  const baseURL = providerBaseURLs(provider)[0].replace(/\/$/, "");
  const stateDir = providerStateDir(provider);
  const checkin = provider.checkin;
  assert.ok(checkin && checkin.type === "preset");
  const namespace = hash(JSON.stringify([providerId, baseURL, checkin.preset]));
  const id = hash(JSON.stringify({ accessToken: "", refreshToken: credential.trim() }));
  const store = new SessionStore(join(stateDir, "checkin"));
  await store.start();
  await store.put(namespace, "panel-auth", id, { accessToken: "private-access", refreshToken });
}

test("旧路由策略迁移到默认模板，保留供应商覆盖并拒绝同名冲突", async t => {
  const parent = await mkdtemp(join(tmpdir(), "gateway-migration-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const directory = join(parent, "private");
  await readOptions(directory);
  const path = join(directory, "options.json");
  const headers = { mode: "whitelist", fields: ["x-trace"] };
  const body = { mode: "blacklist", fields: ["debug"] };
  const providers = { a: { enabled: false, gateway: { body: { mode: "permissive" } } } };
  const legacy = { version: 3, takeoverRouting: { enabled: false, headers, body }, providers };
  await writePrivateFile(path, JSON.stringify(legacy));
  const migrated = await readOptions(directory);
  assert.deepEqual(migrated, { version: 3, takeoverRouting: { enabled: false }, defaultTemplate: { gateway: { headers, body } }, providers });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), migrated);
  const conflicting = JSON.stringify({ ...legacy, defaultTemplate: { gateway: { headers: { mode: "blacklist" } } } });
  await writePrivateFile(path, conflicting);
  await assert.rejects(readOptions(directory), /配置迁移冲突/);
  assert.equal(await readFile(path, "utf8"), conflicting);
});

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
  const expected = { version: 3, telegramAccounts: registry, takeoverRouting, defaultTemplate: defaults, ...layers };
  try {
    assert.deepEqual(state.current.options, expected);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), expected);
    assert.deepEqual(configurations(state.current.options).map(c => c.maxMessages), [50, 80]);
    await assert.rejects(state.save({ version: 4 }, state.current.revision), /校验失败/);
  } finally { await state.close(); }
  await writePrivateFile(path, JSON.stringify({ version: 1, defaultTemplate: { catalogCacheHours: 0 },
    templates: { t: { catalogCacheHours: 0 } }, providers: { main: { enabled: false, catalogCacheHours: 0 } } }));
  const migrated = { version: 3, catalogCacheHours: 0, defaultTemplate: {}, templates: { t: {} }, providers: { main: { enabled: false } } };
  assert.deepEqual(await readOptions(directory), migrated);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), migrated);
  await writePrivateFile(path, JSON.stringify({ version: 2, defaultTemplate: { enableAlphaSearch: true },
    templates: { t: { enableSearch: false } }, providers: { main: { enabled: false, templates: ["t"] },
      other: { enabled: false, enableAlphaSearch: false, enableSearch: true } } }));
  assert.deepEqual(await readOptions(directory), { version: 3, defaultTemplate: { enableSearch: true },
    templates: { t: { enableSearch: false } }, providers: { main: { enabled: false, templates: ["t"], enableSearch: true },
      other: { enabled: false, enableSearch: true } } });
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
  for (const value of [{ version: 4 }, { version: "1" }, { version: null }, { version: 3, global: {} },
    { version: 1, defaultTemplate: { catalogCacheHours: 1 }, templates: { t: { catalogCacheHours: 2 } } },
    { version: 3, providers: { main: { enabled: false, catalogCacheHours: 1 } } }, { catalogCacheHours: -1 },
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
  const empty: ProviderOptions = { version: 3, providers: {} };
  assert.deepEqual(state.current.options, empty);
  const input = { pagePort: 37462, global: { telegramAccounts: registry }, providers: {} };
  const results = await Promise.allSettled([state.save(input, original), state.save({}, original)]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  assert.notEqual(state.current.revision, original);
  assert.deepEqual(JSON.parse(await readFile(join(directory, "options.json"), "utf8")), { version: 3, telegramAccounts: registry, providers: {} });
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

test("presets migrate legacy refresh credentials on check-in and reuse the saved access token after restart", async t => {
  const parent = await mkdtemp(join(tmpdir(), "service-legacy-checkin-"));
  const directory = join(parent, "private");
  const state = await createServiceState(directory, new TelegramLogins());
  t.after(async () => { await state.close(); await rm(parent, { recursive: true, force: true }); });
  const newapi = { access_token: "original-access", new_api_refresh: "session.seed", extra: true };
  const cases = [
    { preset: "xingchi", seed: "seed-refresh", rotated: "rotated-refresh", expected: "rotated-refresh" },
    { preset: "newapi", seed: JSON.stringify(newapi), rotated: "session.rotated",
      expected: JSON.stringify({ ...newapi, new_api_refresh: "session.rotated" }) },
  ];
  const providers = Object.fromEntries(cases.map(({ preset, seed }) => [preset, {
    baseURL: "https://panel.example/v1", models: ["m"], balance: false, stateDir: join(parent, preset),
    key: { key: "inference-key", cred: seed }, checkin: { type: "preset", preset },
  }]));
  await state.save({ providers }, state.current.revision);
  const { options, runtime, revision, registrationRevision } = state.current;
  for (const { preset, seed, rotated } of cases) await saveRotation(options, preset, seed, rotated);

  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (request: Request) => {
    const { pathname } = new URL(request.url);
    paths.push(pathname);
    assert.equal(request.headers.get("authorization"), "Bearer private-access");
    if (pathname === "/api/user/checkin")
      return Response.json({ success: true, data: { enabled: true, stats: { checked_in_today: true } } });
    if (pathname === "/api/v1/user/checkin") return Response.json({ code: 0, data: { claimed_today: true } });
    assert.equal(pathname, "/api/v1/lottery");
    return Response.json({ code: 0, data: { enabled: false } });
  });

  for (const { preset } of cases) {
    const result = await runtime.checkin(preset, "key-1");
    assert.equal(result.outcome, "done", JSON.stringify({ preset, result, paths }));
  }
  const disk = await readOptions(directory);
  for (const { preset, expected } of cases)
    assert.deepEqual(disk.providers?.[preset].key, { key: "inference-key", cred: expected });
  assert.deepEqual((await state.exportOptions()).options, disk);
  assert.equal(state.current.runtime, runtime);
  assert.equal(state.current.registrationRevision, registrationRevision);
  assert.notEqual(state.current.revision, revision);

  await state.close();
  const restarted = await createServiceState(directory, new TelegramLogins());
  try {
    const restartedRevision = restarted.current.revision;
    for (const { preset } of cases) assert.equal((await restarted.current.runtime.checkin(preset, "key-1")).outcome, "done");
    assert.equal(restarted.current.revision, restartedRevision);
    const panelPaths = ["/api/v1/user/checkin", "/api/v1/lottery", "/api/user/checkin"];
    assert.deepEqual(paths, [...panelPaths, ...panelPaths]);
  } finally { await restarted.close(); }
});

test("NewAPI writes the rotated refresh cookie to its pool member and reuses the session after restart", async t => {
  const parent = await mkdtemp(join(tmpdir(), "service-checkin-refresh-"));
  const directory = join(parent, "private");
  const state = await createServiceState(directory, new TelegramLogins());
  t.after(async () => { await state.close(); await rm(parent, { recursive: true, force: true }); });
  const credential = { access_token: "old-access", new_api_refresh: "session.old", extra: true };
  const pool = { id: "key-3", keys: ["other-api", "other-api", { key: "target-api", cred: JSON.stringify(credential) }] };
  await state.save({ templates: { accounts: { apiKey: [pool, "separate-api"] } }, providers: { main: {
    templates: ["accounts"], baseURL: "https://panel.example/v1", models: ["m"], balance: false,
    checkin: { type: "preset", preset: "newapi" }, stateDir: join(parent, "panel"),
  } } }, state.current.revision);
  const { runtime, revision, registrationRevision } = state.current;
  let refreshes = 0;
  t.mock.method(globalThis, "fetch", async (request: Request) => {
    if (new URL(request.url).pathname === "/api/user/auth/refresh") {
      refreshes++;
      assert.match(request.headers.get("cookie")!, /new_api_refresh=session\.old/);
      return Response.json({ success: true, data: { access_token: "new-access", session: { sid: "session" } } },
        { headers: { "set-cookie": "new_api_refresh=session.new; Path=/" } });
    }
    if (request.headers.get("authorization") !== "Bearer new-access") return new Response(null, { status: 401 });
    return Response.json({ success: true, data: { enabled: true, stats: { checked_in_today: true } } });
  });
  assert.equal((await runtime.checkin("main", "key-3~1")).outcome, "done");
  const disk = await readOptions(directory);
  const expected = structuredClone(pool);
  (expected.keys[2] as { cred: string }).cred = JSON.stringify({ ...credential, new_api_refresh: "session.new" });
  assert.deepEqual(disk.providers?.main.apiKey, [expected, "separate-api"]);
  assert.deepEqual(disk.templates?.accounts.apiKey, [pool, "separate-api"]);
  assert.deepEqual((await state.exportOptions()).options, disk);
  assert.equal(state.current.runtime, runtime);
  assert.equal(state.current.registrationRevision, registrationRevision);
  assert.notEqual(state.current.revision, revision);
  assert.equal((await runtime.checkin("main", "key-3~1")).outcome, "done");
  await state.close();
  const restarted = await createServiceState(directory, new TelegramLogins());
  try {
    assert.equal((await restarted.current.runtime.checkin("main", "key-3~1")).outcome, "done");
    assert.equal(refreshes, 1);
  } finally { await restarted.close(); }
});

test("scheduled scripts write back credentials and keep stale page revisions from overwriting them", async t => {
  const parent = await mkdtemp(join(tmpdir(), "service-scheduled-credential-"));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date(2026, 0, 5, 12, 5, 30) });
  const state = await createServiceState(join(parent, "private"), new TelegramLogins());
  t.after(async () => { await state.close(); await rm(parent, { recursive: true, force: true }); });
  const saved = await state.save({ providers: { main: {
    key: "inference-key", cred: "old-credential", baseURL: "https://panel.example/v1", models: ["m"], balance: false,
    stateDir: join(parent, "panel"), checkinCron: "* * * * *", checkin: { type: "code", source: 'await ctx.saveCredential("new-credential"); return { outcome: "done", message: "new-credential" };' }
  } } }, state.current.revision);
  const completed = Promise.withResolvers<void>();
  t.mock.method(console, "info", () => completed.resolve());
  t.mock.method(console, "warn", () => completed.reject(new Error("定时签到失败")));
  state.activate();
  t.mock.timers.tick(0);
  await completed.promise;
  assert.deepEqual(state.current.options.providers?.main.key, { key: "inference-key", cred: "new-credential" });
  const [entry] = await state.current.runtime.overview();
  assert.deepEqual(entry.checkin.result, { outcome: "done", message: "[REDACTED]" });
  await assert.rejects(state.save(saved.options, saved.revision), /配置已被修改/);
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
