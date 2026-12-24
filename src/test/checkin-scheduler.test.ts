import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../page/checkin-cron.ts";
import { CheckinScheduler } from "../lib/checkin/scheduler.ts";
import { providerAccounts } from "../lib/provider-config.ts";

const cron = globalThis.AutocompactCheckinCron;
const monday = (hour = 12, minute = 5) => new Date(2026, 0, 5, hour, minute, 30);

test("Cron matches local calendar fields, stepped ranges and Sunday aliases", () => {
  const daily = cron.compile(cron.defaultExpression);
  assert.ok(daily(monday(0)));
  assert.ok(!daily(monday()));
  assert.ok(cron.compile("  1-10/2,20\t*/6  1-31/2 1-12/2 2  ")(monday()));
  assert.ok(!cron.compile("1-10/3 */6 * * *")(monday()));
  const sunday = new Date(2026, 0, 4, 12, 5);
  for (const day of ["0", "7", "1-7/2"]) assert.ok(cron.compile(`* * * * ${day}`)(sunday));
  assert.ok(!cron.compile("* * * * 2-7/2")(sunday));
  assert.ok(cron.compile("* * 3 * 1")(monday()));
  assert.ok(!cron.compile("* * */2 * 2")(monday()));
  assert.ok(!cron.compile("* * 4 * *,2")(monday()));
  assert.ok(cron.compile("* * 4 * 2,*")(monday()));
  assert.ok(cron.compile("* * 31 2 *"));
  assert.ok(cron.compile("*/9007199254740991 * * * *")(monday(0, 0)));
  for (const invalid of [null, 5, true, [], "", "@daily", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *",
    "* * 32 * *", "* * * 0 *", "* * * 13 *", "* * * * 8", "* * * * MON", ...["-1", "5-4", "1,,2", "1,", ",2", "1/2", "1.5", "*/0", "*/-1", "*/9007199254740992", "1-2/0", "1-60", "1+1"].map((m) => `${m} * * * *`)])
    assert.equal(cron.compile(invalid), null, String(invalid));
});

async function fixture(t: TestContext, now = monday()) {
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-schedule-"));
  const directory = join(stateDir, "checkin-schedule");
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["Date"], now });
  const requests: string[] = [], logs: string[] = [];
  for (const level of ["info", "warn"] as const) t.mock.method(console, level, (...args) => logs.push([level, ...args].join(" ")));
  t.mock.method(globalThis, "fetch", async (request: Request) => {
    requests.push(await request.text());
    return new Response("private-response");
  });
  const source = `
    if (ctx.provider !== undefined) throw new Error("unexpected host provider");
    const response = await ctx.fetch("/private-script", { method: "POST", body: ctx.credential });
    return { outcome: ctx.credential === "private-failed" ? "failed" : "claimed", message: await response.text(), until: "2099-01-01" };
  `;
  function job({ id = "main", keyId = "one", key = "private-key", cred = "private-cred", baseURL = "https://example.test/v1", expression = "* * * * *" } = {}) {
    const [account] = providerAccounts({ baseURL, stateDir, key: { id: keyId, key, cred }, checkin: { type: "code", source } }, id);
    return { account, baseURL, matches: cron.compile(expression) };
  }
  return { requests, logs, directory, job };
}

test("only current matching minutes run, including twice on one day, never catching up", async (t) => {
  const { job, directory, requests } = await fixture(t, monday(0, 4));
  const scheduled = job({ expression: "5 0,12 * * *" });
  const scheduler = new CheckinScheduler([scheduled]);
  await scheduler.runDue();
  await assert.rejects(readdir(directory), { code: "ENOENT" });
  for (const hour of [0, 12]) {
    t.mock.timers.setTime(+monday(hour));
    await scheduler.runDue();
    await scheduler.runDue();
    assert.equal(requests.length, hour === 0 ? 1 : 2);
  }
  t.mock.timers.setTime(+monday(12, 6));
  const restart = new CheckinScheduler([scheduled]);
  await restart.runDue();
  t.mock.timers.tick(86400000);
  await restart.runDue();
  restart.stop();
  t.mock.timers.tick(86400000 - 60000);
  await restart.runDue();
  assert.equal(requests.length, 2);
});

test("overlapping hosts reserve once per account and minute regardless of failure, until, or schedule reload", async (t) => {
  const { job, requests, logs, directory } = await fixture(t);
  const jobs = [job(), job({ keyId: "two", cred: "private-failed" })];
  const first = new CheckinScheduler(jobs);
  await Promise.all([first.runDue(), new CheckinScheduler(jobs).runDue()]);
  await new CheckinScheduler([job({ key: "other-key", cred: " private-cred ", expression: "5 12 * * *" }), jobs[1]]).runDue();
  assert.deepEqual(requests.sort(), ["private-cred", "private-failed"]);
  assert.deepEqual(logs.sort(), ["info [magpie-advanced-provider] advanced-checkin main one claimed", "warn [magpie-advanced-provider] advanced-checkin main two failed"]);
  for (const file of (await readdir(directory)).filter((name) => name.endsWith(".json"))) {
    const text = await readFile(join(directory, file), "utf8");
    assert.doesNotMatch(text, /private-|example\.test|ctx\./);
    assert.deepEqual(JSON.parse(text).value, { minute: Math.floor(+monday() / 60000) });
  }
  await new CheckinScheduler([job({ cred: "replacement" }), job({ keyId: "other" }), job({ id: "other" }), job({ baseURL: "https://other.test" })]).runDue();
  assert.equal(requests.length, 6);
  t.mock.timers.tick(60000);
  await first.runDue();
  assert.deepEqual(requests.slice(6).sort(), ["private-cred", "private-failed"]);
  t.mock.timers.setTime(+monday());
  await first.runDue();
  assert.equal(requests.length, 8);
});

test("changing Telegram applications does not replay an already reserved account minute", async t => {
  const { job, requests } = await fixture(t);
  const scheduled = job({ cred: "personal" });
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = scheduled.account.config.stateDir;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  });
  scheduled.account.config.checkin = { type: "code", source: `
    await ctx.fetch("/checkin", { method: "POST", body: ctx.telegram ? "bound" : "unbound" });
    return { outcome: "done" };
  ` };
  const telegram = { id: "personal", apiId: 12345, apiHash: "0123456789abcdef0123456789abcdef" };
  await new CheckinScheduler([{ ...scheduled, telegram }]).runDue();
  const restart = new CheckinScheduler([{ ...scheduled, telegram: { ...telegram, apiId: 67890 } }]);
  await restart.runDue();
  await new CheckinScheduler([scheduled]).runDue();
  assert.deepEqual(requests, ["bound"]);
  t.mock.timers.tick(60000);
  await restart.runDue();
  assert.deepEqual(requests, ["bound", "bound"]);
});

test("each outcome including timeout consumes only its own matching minute", async (t) => {
  const { job, requests, logs } = await fixture(t);
  const scheduled = job();
  scheduled.account.config.checkin = { type: "code", timeoutMs: 100, source: `
    await ctx.fetch("/checkin", { method: "POST", body: "attempt" });
    const outcome = ["done", "ineligible", "inactive", "captcha", "timeout", "claimed"][new Date().getMinutes() - 5];
    if (outcome === "timeout") {
      const { promise, resolve } = Promise.withResolvers();
      ctx.signal.addEventListener("abort", resolve);
      await promise;
    }
    return { outcome };
  ` };
  const scheduler = new CheckinScheduler([scheduled]);
  for (const outcome of ["done", "ineligible", "inactive", "captcha", "failed", "claimed"]) {
    await scheduler.runDue();
    await scheduler.runDue();
    assert.equal(logs.at(-1).split(" ").at(-1), outcome);
    t.mock.timers.tick(60000);
  }
  assert.equal(requests.length, 6);
});

test("corrupt or unavailable reservations block dispatch without leaking state or overwriting damage", async (t) => {
  const { job, requests, logs, directory } = await fixture(t);
  const scheduler = new CheckinScheduler([job()]);
  await scheduler.runDue();
  const path = join(directory, (await readdir(directory)).find((file) => file.endsWith(".json")));
  const record = JSON.parse(await readFile(path, "utf8"));
  t.mock.timers.tick(60000);
  const damaged = ["private-broken-json", ...[null, {}, { minute: -1 }, { minute: 0.5 }, { minute: "0" }, { minute: 2 ** 53 }].map((value) => JSON.stringify({ ...record, value }))];
  for (const text of damaged) {
    await writeFile(path, text);
    await scheduler.runDue();
    assert.equal(await readFile(path, "utf8"), text);
  }
  await rm(directory, { recursive: true });
  await writeFile(directory, "private-unavailable");
  await scheduler.runDue();
  assert.equal(requests.length, 1);
  assert.deepEqual(logs.slice(1), Array(damaged.length + 1).fill("warn [magpie-advanced-provider] advanced-checkin main one state-error"));
});

test("a slow account holds its lock; stopped and expired waiters never dispatch late", async (t) => {
  const { job, logs } = await fixture(t);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    started.resolve();
    await release.promise;
    return new Response();
  });
  const jobs = [job()];
  const running = new CheckinScheduler(jobs).runDue();
  await started.promise;
  t.mock.timers.tick(60000);
  const waiter = new CheckinScheduler(jobs);
  const cancelled = waiter.runDue();
  const pending = new CheckinScheduler(jobs).runDue();
  waiter.stop();
  await cancelled;
  t.mock.timers.tick(60000);
  release.resolve();
  await Promise.all([running, pending]);
  assert.equal(calls, 1);
  assert.deepEqual(logs, ["info [magpie-advanced-provider] advanced-checkin main one claimed"]);
});

test("due check-ins run with bounded concurrency", async (t) => {
  const { job } = await fixture(t);
  let active = 0, peak = 0;
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async () => {
    active++;
    peak = Math.max(peak, active);
    if (active === 4) started.resolve();
    await release.promise;
    active--;
    return new Response("ok");
  });
  const jobs = Array.from({ length: 6 }, (_, index) => job({ keyId: `key-${index}`, key: `secret-${index}`, cred: `cred-${index}` }));
  const running = new CheckinScheduler(jobs).runDue();
  await started.promise;
  assert.equal(peak, 4);
  release.resolve();
  await running;
  assert.equal(peak, 4);
});
