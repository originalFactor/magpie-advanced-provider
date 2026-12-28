// Real Magpie Provider + Bun host. No user settings or
// real upstream accounts are accessed; all HTTP model calls stay on loopback.
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { once } from "node:events";
import { watch } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, readFile, readdir, mkdir, copyFile, cp, symlink, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { serviceVersion } from "../lib/service-contract.ts";
import type { JsonObject } from "../lib/types.ts";
import type { ProviderConfig } from "../lib/provider-config.ts";

interface PluginListing {
  loaded: { spec: string; provides: string[] }[];
  providers: { id: string; searches?: boolean }[];
  middleware?: Record<string, unknown>;
}
interface ResponseBody {
  id: string;
  output: { content?: { text?: string }[] }[];
}
interface QuotaCard {
  provider: string;
  error?: string;
  windows: { name: string; balance: number; aside: boolean }[];
}
type Accounts = Record<string, { key?: string }>;
type Credential = string | undefined;
type Header = IncomingHttpHeaders[string];
interface SessionObservation { id: Header; cacheKey?: string }
interface MessageRequest { path: string; headers: IncomingHttpHeaders; body: { messages: JsonObject[] } }
interface FallbackAttempt { pair: string; method?: string; path?: string }
interface SessionAttempt {
  marker: string;
  key: Credential;
  sessionId?: string;
  cacheKey?: string;
  metadataSessionId?: string;
  headerSessionId: Header;
  headerSessionAlias: Header;
  turnState: Header;
}
interface BillingRequest {
  path: string;
  key: Credential;
  method?: string;
  apiKey: Header;
  start?: string | null;
  end?: string | null;
}
interface PanelRequest {
  path: string;
  key: Credential;
  method?: string;
  apiKey: Header;
  cookie?: string;
}
interface SessionOptions {
  maxMessages?: number;
  maxRequests?: number;
  handoff?: ProviderConfig["handoff"];
  headers?: Record<string, string>;
  postCompactionInput?: ProviderConfig["postCompactionInput"];
  postCompactionEvents?: ProviderConfig["postCompactionEvents"];
  enablePack?: boolean;
  summary?: { provider: string; model: string; prompt: string };
}
type ExpectedStatus = number | number[];
interface LifecycleSnapshot { token: string; registrationRevision: string }

const sandbox = await mkdtemp(join(tmpdir(), "magpie-autocompact-integration-"));
// Reuse installed runtime binaries without sharing settings or mutable state.
// A cold isolated cache otherwise makes tests depend on a Bun download finishing
// within Magpie's plugin-start deadline.
const runtimeCache = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "magpie", "bun");
try {
  for (const entry of await readdir(runtimeCache, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+\.\d+\.\d+$/.test(entry.name)) continue;
    const target = join(sandbox, ".cache", "magpie", "bun", entry.name);
    await mkdir(target, { recursive: true });
    const executable = process.platform === "win32" ? "magpie-bun.exe" : "magpie-bun";
    try { await copyFile(join(runtimeCache, entry.name, executable), join(target, executable)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
const upstreamRequests: (JsonObject & { input: JsonObject[] })[] = [];
const upstreamCredentials: Credential[] = [], compactCredentials: Credential[] = [], modelCredentials: Credential[] = [];
const upstreamSessions: SessionObservation[] = [], compactSessions: SessionObservation[] = [];
const nativeSearchRequests: { body: JsonObject; headers: IncomingHttpHeaders }[] = [];
let summaryCalls = 0, compactCalls = 0, rejectSummary = false, logs = "";
let gateway: ChildProcessWithoutNullStreams | undefined;
let gatewayError: Error | undefined;
let service: ChildProcessWithoutNullStreams | undefined;
let serviceExit: Promise<[number | null, NodeJS.Signals | null]> | undefined;
const secrets = new Set<string>();
let rejectTrigger = false, rejectCompact = false, rejectProviderSummary = false, rejectMessageSummary = false;
const compactionAttempts: ("trigger" | "compact" | "summary")[] = [];
const providerSummaries: { input: JsonObject[] }[] = [];
const messageRequests: MessageRequest[] = [], messageSummaries: MessageRequest[] = [];
const upstreamWire: { path: string; headers: IncomingHttpHeaders }[] = [];
const storedResponses = new Map<string, { reply: ResponseBody; history: JsonObject[] }>();
const storedConversations = new Map<string, JsonObject[]>([["conv_integration", []]]);
let responseNumber = 0;
const editBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0x80]);
let lifecycleStreamStarted = Promise.withResolvers<{ closed: Promise<void> }>();
let lifecycleStreamClosed = false;
const upstream = createServer(async (req, res) => {
  upstreamWire.push({ path: req.url!, headers: { ...req.headers } });
  if (req.url === "/v1/images/edits") {
    // Node's fetch accepts an async iterable body, unlike the DOM BodyInit type.
    const form = await new Response(req as unknown as BodyInit, { headers: req.headers as HeadersInit }).formData();
    const file = form.get("image") as File | null;
    if (form.get("model") !== "canvas" || !file || !Buffer.from(await file.arrayBuffer()).equals(editBytes)) {
      res.writeHead(400).end("incorrect multipart edit"); return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ b64_json: "ZWRpdA==" }] })); return;
  }
  let raw = ""; for await (const chunk of req) raw += chunk;
  if (req.method === "HEAD") { res.writeHead(404).end(); return; }
  if (req.method === "GET") {
    res.setHeader("content-type", "application/json");
    const path = new URL(req.url!, "http://localhost").pathname;
    if (/^\/v1\/responses\//.test(path)) { res.end(JSON.stringify(storedResponses.get(path.split("/").at(-1)!)?.reply ?? {})); return; }
    if (/^\/v1\/conversations\/[^/]+\/items$/.test(path)) { res.end(JSON.stringify({ data: storedConversations.get(path.split("/").at(-2)!) ?? [], has_more: false })); return; }
    modelCredentials.push(req.headers.authorization);
    res.end(JSON.stringify({ object: "list", data: [{ id: "test", object: "model" }] })); return;
  }
  const body = JSON.parse(raw);
  if (req.url === "/lifecycle-hold/v1/responses") {
    assert.equal(body.stream, true);
    assert.equal(req.headers.authorization, "Bearer local-lifecycle-key-b");
    const closed = Promise.withResolvers<void>();
    res.once("close", () => { lifecycleStreamClosed = true; closed.resolve(); });
    res.setHeader("content-type", "text/event-stream");
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: {
      id: "resp_lifecycle_hold", object: "response", model: "test", status: "in_progress", output: [],
    } })}\n\n`);
    // The host SDK starts downstream output on its first content delta.
    res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta",
      item_id: "msg_lifecycle_hold", output_index: 0, content_index: 0, delta: "held reply" })}\n\n`);
    lifecycleStreamStarted.resolve({ closed: closed.promise });
    return;
  }
  if (req.url === "/v1/images/generations") {
    if (req.headers.authorization !== "Bearer configured-key-a" || body.model !== "canvas") {
      res.writeHead(400).end("unexpected image credentials or model"); return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ b64_json: "aW1hZ2U=" }] })); return;
  }
  if (req.url === "/v1/alpha/search") {
    nativeSearchRequests.push({ body, headers: { ...req.headers } });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ encrypted_output: "native-search-cipher", output: "Native alpha search result", results: [
      { type: "text_result", ref_id: "turn0search0", url: "https://example.com/result" },
    ] })); return;
  }
  if (["/v1/chat/completions", "/v1/messages"].includes(req.url!)) {
    const isSummary = (req.url === "/v1/messages" ? body.system : body.messages?.[0]?.content)?.startsWith?.("You are an expert context compression engine.");
    const row = { path: req.url!, body, headers: { ...req.headers } };
    (isSummary ? messageSummaries : messageRequests).push(row);
    if (isSummary) {
      if (rejectMessageSummary) { res.writeHead(503).end(JSON.stringify({ error: { message: "Message summary unavailable" } })); return; }
      const text = "Summary from message model.";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(req.url === "/v1/messages" ? { type: "message", content: [{ type: "text", text }], stop_reason: "end_turn" }
        : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: text } }] })); return;
    }
    if (req.url === "/v1/messages") {
      const reply = { id: `msg_local_${++responseNumber}`, type: "message", role: "assistant", model: body.model,
        content: [{ type: "text", text: "anthropic reply" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 3 } };
      if (!body.stream) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(reply)); return; }
      res.setHeader("content-type", "text/event-stream");
      for (const event of [
        { type: "message_start", message: { ...reply, content: [], stop_reason: null } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "anthropic reply" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
        { type: "message_stop" },
      ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end(); return;
    }
  }
  if (req.url === "/v1/conversations") {
    const id = `conv_shadow_${++responseNumber}`; storedConversations.set(id, body.items ?? []);
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ id, object: "conversation" })); return;
  }
  if (req.url === "/summary-api/v1/chat/completions") {
    summaryCalls++;
    assert.equal(req.headers.authorization, "Bearer local-summary-key");
    assert.equal(req.headers["session-id"], undefined);
    assert.equal(body.model, "small-actual");
    assert.equal(body.messages[0].content, "自定义摘要提示词：保留任务与待办，只输出摘要。");
    if (rejectSummary) { res.writeHead(503).end("{}"); return; }
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "Summary from internal model." } }] })); return;
  }
  if (req.url === "/v1/responses/compact") {
    compactionAttempts.push("compact");
    if (rejectCompact) { res.writeHead(429).end(JSON.stringify({ error: { type: "rate_limit_error", message: "compact endpoint unavailable" } })); return; }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "compact_window", object: "response.compaction", output: [{ type: "compaction", encrypted_content: "standalone-opaque-context" }] })); return;
  }
  if (body.input?.at(-1)?.type === "compaction_trigger") {
    compactionAttempts.push("trigger");
    compactCalls++; compactCredentials.push(req.headers.authorization);
    compactSessions.push({ id: req.headers["session-id"], cacheKey: body.prompt_cache_key });
    if (rejectTrigger) { res.writeHead(503).end(JSON.stringify({ error: { message: "trigger unavailable" } })); return; }
    assert.equal(body.stream, true);
    res.setHeader("content-type", "text/event-stream");
    res.write(`data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_compact", object: "response", status: "completed", output: [{ type: "compaction", id: "cmp_local", encrypted_content: "local-opaque-context" }] } })}\n\n`);
    // Hold the first HTTP stream open: the terminal event must suffice for inference.
    if (compactCalls !== 1) res.end();
    return;
  }
  if (body.input?.[0]?.role === "system" && body.input[0].content?.startsWith("You are an expert context compression engine.")) {
    compactionAttempts.push("summary");
    providerSummaries.push(body);
    if (rejectProviderSummary) { res.writeHead(503).end(JSON.stringify({ error: { message: "provider summary unavailable" } })); return; }
    res.setHeader("content-type", "text/event-stream");
    res.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: "summary_internal", status: "completed", output: [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Summary from provider model." }] },
    ] } })}\n\n`); return;
  }
  upstreamRequests.push(body); upstreamCredentials.push(req.headers.authorization);
  upstreamSessions.push({ id: req.headers["session-id"], cacheKey: body.prompt_cache_key });
  if (req.url!.includes("responses")) {
    const id = `resp_local_${++responseNumber}`;
    const conversation = typeof body.conversation === "string" ? body.conversation : body.conversation?.id;
    const input = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input ?? [];
    const base = conversation ? storedConversations.get(conversation) ?? [] : storedResponses.get(body.previous_response_id)?.history ?? [];
    const text = body.instructions?.includes("<HANDOFF.md>") ? "native reply\n<HANDOFF.md>Verified the plan.</HANDOFF.md>" : "native reply";
    const reply = { id, object: "response", status: "completed", model: "test", previous_response_id: body.previous_response_id ?? null, conversation: conversation ? { id: conversation } : null,
      output: [{ type: "message", id: `msg_${responseNumber}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
    const history = [...base, ...input, ...reply.output]; storedResponses.set(id, { reply, history });
    if (conversation) storedConversations.set(conversation, history);
    if (body.stream) {
      res.setHeader("content-type", "text/event-stream");
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { ...reply, status: "in_progress", output: [] } })}\n\n`);
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: reply.output[0].id, output_index: 0, content_index: 0, delta: text })}\n\n`);
      res.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: reply })}\n\n`);
    } else { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(reply)); }
    return;
  }
  const reply = { id: "chatcmpl-local", object: "chat.completion", created: 1, model: "test", choices: [{ index: 0, message: { role: "assistant", content: "transparent reply" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } };
  if (body.stream) {
    res.setHeader("content-type", "text/event-stream");
    for (const [delta, finish_reason] of [[{ role: "assistant", content: "transparent " }, null], [{ content: "reply" }, null], [{}, "stop"]])
      res.write(`data: ${JSON.stringify({ id: reply.id, object: "chat.completion.chunk", created: 1, model: "test", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  } else { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(reply)); }
});
upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
const upstreamURL = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
const fallbackAttempts: FallbackAttempt[] = [], fallbackSessionAttempts: SessionAttempt[] = [];
const fallbackSessionSuccess = new Map<string, Set<string>>();
const fallbackRetryFailures = new Map<string, number>();
let fallbackSuccess = "b:local-fallback-key-2";
const fallbackUpstreams: Server[] = [];
for (const base of ["a", "b"]) {
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    if (req.method === "HEAD") { res.writeHead(404).end(); return; }
    const key = req.headers.authorization?.replace(/^Bearer /, "");
    const pair = `${base}:${key}`;
    fallbackAttempts.push({ pair, method: req.method, path: req.url });
    const body = raw ? JSON.parse(raw) : undefined;
    const marker = [...fallbackSessionSuccess.keys()].find((value) => JSON.stringify(body?.input ?? "").includes(value));
    const allowed = marker === undefined ? undefined : fallbackSessionSuccess.get(marker);
    if (marker) fallbackSessionAttempts.push({ marker, key, sessionId: body.session_id,
      cacheKey: body.prompt_cache_key, metadataSessionId: body.metadata?.session_id,
      headerSessionId: req.headers["session-id"], headerSessionAlias: req.headers.session_id,
      turnState: req.headers["x-codex-turn-state"] });
    res.setHeader("content-type", "application/json");
    const retryLabel = [...fallbackRetryFailures.keys()].find((value) => JSON.stringify(body?.input ?? "").includes(value));
    if (retryLabel && (fallbackRetryFailures.get(retryLabel) ?? 0) > 0) {
      fallbackRetryFailures.set(retryLabel, fallbackRetryFailures.get(retryLabel)! - 1);
      res.writeHead(503).end(JSON.stringify({ error: { message: "Local transient retry failure" } })); return;
    }
    if (allowed ? !allowed.has(pair) : pair !== fallbackSuccess) {
      const status = key === "local-fallback-key-1" ? (base === "a" ? 401 : 403) : 503;
      res.writeHead(status).end(JSON.stringify({ error: { message: "Local fallback candidate unavailable" } })); return;
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      res.end(JSON.stringify({ object: "list", data: [{ id: "test", object: "model" }] })); return;
    }
    if (req.method !== "POST" || req.url !== "/v1/responses") { res.writeHead(404).end("{}"); return; }
    const reply = { id: `resp_fallback_${++responseNumber}`, object: "response", status: "completed", model: "test",
      output: [{ type: "message", id: `msg_fallback_${responseNumber}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "fallback reply", annotations: [] }] }],
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
    if (body.stream) {
      res.setHeader("content-type", "text/event-stream");
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { ...reply, status: "in_progress", output: [] } })}\n\n`);
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: reply.output[0].id, output_index: 0, content_index: 0, delta: "fallback reply" })}\n\n`);
      res.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: reply })}\n\n`);
    } else res.end(JSON.stringify(reply));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  fallbackUpstreams.push(server);
}
const fallbackURLs = fallbackUpstreams.map((server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
const balanceRequests: BillingRequest[] = [], balanceInference: { path: string; key: Credential }[] = [];
const checkinRequests: { key: Credential; method?: string }[] = [], presetRequests: PanelRequest[] = [], omniaiRequests: PanelRequest[] = [];
let presetSigned = false, presetTickets = 1, presetBoxes = 1;
const balanceFailure = "private-billing-body-with-balance-error-key";
const balanceAccounts = new Map<string, { limit: number | string; used: number | string }>([
  ["balance-key-a", { limit: 50, used: 1234 }],
  ["balance-key-b", { limit: 20, used: 2000 }],
  ["balance-fallback-key", { limit: "15", used: "250" }],
  ["balance-partial-key", { limit: 8, used: 50 }],
  ["balance-root-key", { limit: 9, used: 125 }],
]);
const billingUpstream = createServer(async (req, res) => {
  let raw = ""; for await (const chunk of req) raw += chunk;
  const url = new URL(req.url!, "http://localhost"), path = url.pathname;
  const key = req.headers.authorization?.replace(/^Bearer /, "");
  res.setHeader("content-type", "application/json");
  if (path.startsWith("/api/v1/")) {
    const isOmniRefresh = path === "/api/v1/auth/refresh" && JSON.parse(raw).refresh_token === "omniai-refresh-seed";
    (isOmniRefresh ? omniaiRequests : presetRequests).push({ path, key, method: req.method, apiKey: req.headers["x-api-key"], cookie: req.headers.cookie });
    if (path === "/api/v1/auth/refresh") {
      assert.equal(key, undefined);
      if (isOmniRefresh) {
        assert.deepEqual(JSON.parse(raw), { refresh_token: "omniai-refresh-seed" });
        assert.equal(req.headers["x-api-key"], undefined);
        assert.equal(req.headers.cookie, undefined);
        res.end(JSON.stringify({ code: 0, data: { access_token: "omniai-panel-access", refresh_token: "omniai-refresh-rotated", expires_in: 3600 } })); return;
      }
      assert.deepEqual(JSON.parse(raw), { refresh_token: "preset-refresh-seed" });
      res.end(JSON.stringify({ code: 0, data: { access_token: "preset-panel-jwt", refresh_token: "preset-refresh-rotated" } })); return;
    }
    if (key !== "preset-panel-jwt") { res.writeHead(401).end(JSON.stringify({ code: 1 })); return; }
    let data;
    if (path === "/api/v1/user/checkin") {
      if (req.method === "POST") { presetSigned = true; data = { amount: 2, status: { total_count: 3 } }; }
      else data = { enabled: true, claimed_today: presetSigned, next_claim_at: "2027-01-01T00:00:00Z" };
    } else if (path === "/api/v1/lottery") data = { enabled: true, available_tickets: presetTickets, available_blind_boxes: presetBoxes };
    else if (path === "/api/v1/lottery/blind-box") data = { enabled: true, available: presetBoxes };
    else if (path === "/api/v1/lottery/blind-box/open") { presetBoxes--; data = { prize_kind: "balance", prize_amount: 1, available: presetBoxes }; }
    else if (path === "/api/v1/lottery/draw") { presetTickets--; presetBoxes++; data = { prize_kind: "blind_box", available_tickets: presetTickets, available_blind_boxes: presetBoxes }; }
    else { res.writeHead(404).end("{}"); return; }
    res.end(JSON.stringify({ code: 0, data })); return;
  }
  if (path === "/api/checkin/status") {
    omniaiRequests.push({ path, key, method: req.method, apiKey: req.headers["x-api-key"], cookie: req.headers.cookie });
    if (key !== "omniai-panel-access") { res.writeHead(401).end(JSON.stringify({ code: 1 })); return; }
    res.end(JSON.stringify({ code: 0, data: { enabled: true, checked_in: false, can_checkin: true,
      next_reset_at: "2027-01-01T00:00:00Z", streak: 2 } })); return;
  }
  if (path === "/api/checkin") {
    omniaiRequests.push({ path, key, method: req.method, apiKey: req.headers["x-api-key"], cookie: req.headers.cookie });
    if (key !== "omniai-panel-access") { res.writeHead(401).end(JSON.stringify({ code: 1 })); return; }
    res.end(JSON.stringify({ code: 0, data: { amount: 5, streak: 3 } })); return;
  }
  if (path === "/checkin") {
    checkinRequests.push({ key, method: req.method });
    res.end(JSON.stringify({ credit: 1.25 })); return;
  }
  if (key === "balance-sub2api-key" || key === "balance-none-key") {
    balanceRequests.push({ path, key, method: req.method, apiKey: req.headers["x-api-key"] });
    if (path === "/proxy/v1/usage" && key === "balance-sub2api-key") res.end(JSON.stringify({ mode: "unrestricted", isValid: true, remaining: 18.75, balance: 18.75, unit: "USD" }));
    else res.writeHead(404).end("{}");
    return;
  }
  if (path.endsWith("/dashboard/billing/subscription") || path.endsWith("/dashboard/billing/usage")) {
    balanceRequests.push({ path, key, method: req.method, start: url.searchParams.get("start_date"), end: url.searchParams.get("end_date"), apiKey: req.headers["x-api-key"] });
    if (key && ["balance-error-key", "balance-error-key-2", "balance-partial-error-key"].includes(key)) { res.writeHead(503).end(JSON.stringify({ error: { message: balanceFailure } })); return; }
    const account = key && balanceAccounts.get(key);
    const expectedBase = key === "balance-root-key" ? "/dashboard/billing/" : "/v1/dashboard/billing/";
    if (!account || !path.startsWith(expectedBase)) { res.writeHead(404).end("{}"); return; }
    res.end(JSON.stringify(path.endsWith("/subscription") ? { hard_limit_usd: account.limit } : { total_usage: account.used })); return;
  }
  if (req.method === "POST" && path.endsWith("/responses")) {
    balanceInference.push({ path, key });
    if (key !== "balance-key-b" && !(path === "/backup/v1/responses" && key === "balance-fallback-key")) {
      res.writeHead(503).end(JSON.stringify({ error: { message: "Try the next local inference candidate" } })); return;
    }
    const body = JSON.parse(raw);
    const reply = { id: `resp_balance_${++responseNumber}`, object: "response", status: "completed", model: "test",
      output: [{ type: "message", id: `msg_balance_${responseNumber}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "balance inference reply", annotations: [] }] }],
      usage: { input_tokens: 2, output_tokens: 2, total_tokens: 4 } };
    if (body.stream) {
      res.setHeader("content-type", "text/event-stream");
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { ...reply, status: "in_progress", output: [] } })}\n\n`);
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: reply.output[0].id, output_index: 0, content_index: 0, delta: "balance inference reply" })}\n\n`);
      res.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: reply })}\n\n`);
    } else res.end(JSON.stringify(reply));
    return;
  }
  res.writeHead(404).end("{}");
});
billingUpstream.listen(0, "127.0.0.1"); await once(billingUpstream, "listening");
const billingURL = `http://127.0.0.1:${(billingUpstream.address() as AddressInfo).port}`;
// Reserve together so gateway, independent service and browser never collide.
const browserOnly = process.argv.includes("--browser-only");
const lifecycleOnly = process.argv.includes("--lifecycle-only");
const probes = Array.from({ length: browserOnly ? 3 : 2 }, () => createServer());
await Promise.all(probes.map((server) => once(server.listen(0, "127.0.0.1"), "listening")));
const [gatewayPort, pagePort, webPort] = probes.map((server) => (server.address() as AddressInfo).port);
await Promise.all(probes.map((server) => once(server.close(), "close")));
const addr = `127.0.0.1:${gatewayPort}`;
// Never let first-load defaults connect to the user's service. Change only the
// sandbox copy's connection defaults, preserving the actual published package.
const sourceDir = resolve(process.env.MAGPIE_PLUGIN_DIR ?? ".");
const pluginDir = join(sandbox, "plugin");
const bun = process.env.BUN_BIN ?? "bun";
// The Windows .com launcher starts a separate .exe. Killing that launcher
// leaves its gateway alive; spawn the actual CLI process so restarts stop it.
const magpie = process.env.MAGPIE_BIN ?? (process.platform === "win32"
  ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Programs", "magpie", "magpie.exe") : "magpie");
// Inherit only executable-launch essentials, never provider credentials or agent
// config overrides. Windows Go programs resolve homes independently of HOME.
const launchEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|LANG|LC_ALL)$/i.test(name)));
const temp = join(sandbox, "tmp"); await mkdir(temp, { recursive: true });
const env = { ...launchEnv, ...(process.platform === "win32" ? { MAGPIE_COM: "1", HOMEDRIVE: sandbox.slice(0, 2), HOMEPATH: sandbox.slice(2) } : {}),
  HOME: sandbox, USERPROFILE: sandbox, ALLUSERSPROFILE: join(sandbox, "ProgramData"), PROGRAMDATA: join(sandbox, "ProgramData"),
  APPDATA: join(sandbox, "AppData", "Roaming"), LOCALAPPDATA: join(sandbox, "AppData", "Local"), TEMP: temp, TMP: temp, TMPDIR: temp,
  XDG_CONFIG_HOME: join(sandbox, ".config"), XDG_CACHE_HOME: join(sandbox, ".cache"), XDG_STATE_HOME: join(sandbox, ".state"), XDG_DATA_HOME: join(sandbox, ".local/share"),
  CODEX_HOME: join(sandbox, ".codex"), CLAUDE_CONFIG_DIR: join(sandbox, ".claude"), GEMINI_CLI_HOME: sandbox, OPENCODE_CONFIG_DIR: join(sandbox, ".config", "opencode"),
  MAGPIE_ADDR: addr, MAGPIE_NO_ACCOUNTS: "1", ...(browserOnly ? { MAGPIE_WEB_KEY: "isolated-browser-integration-key" } : {}) };

let expectedProviders: string[] = [];
// Magpie ignores cross-process saves of identical effective options. Both forms
// normalize to the same listener port but change its actual host input.
let lifecyclePagePort: number | string = pagePort;
function command(args: string[], input = "", expectedCode = 0, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { promise, resolve: resolveCommand, reject } = Promise.withResolvers<string>();
  const child = spawn(magpie, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  const abort = () => { child.kill("SIGKILL"); };
  signal?.addEventListener("abort", abort, { once: true });
  child.stdin.end(input);
  let out = "", errors = "";
  child.stdout.on("data", (b) => out += b);
  child.stderr.on("data", (b) => { errors += b; logs += b; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
  child.on("error", (error) => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(error); });
  child.on("exit", (code) => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    // Plugin hosts may inherit a CLI pipe after the CLI itself exits. Keep
    // collecting output without letting those inherited handles pin Node.
    (child.stdout as Socket).unref?.(); (child.stderr as Socket).unref?.();
    if (code === expectedCode) resolveCommand(out);
    else reject(new Error(`magpie ${args.slice(0, 2).join(" ")} failed: ${errors}${out}`));
  });
  return promise;
}

const serviceURL = `http://127.0.0.1:${pagePort}`;
const connectionPath = join(env.XDG_CONFIG_HOME, "advanced-provider", "service.json");

async function copyPlugin() {
  const manifest = JSON.parse(await readFile(join(sourceDir, "package.json"), "utf8"));
  await mkdir(pluginDir, { recursive: true });
  await Promise.all((manifest.files as string[]).map(async (path) => {
    await mkdir(join(pluginDir, path, ".."), { recursive: true });
    await cp(join(sourceDir, path), join(pluginDir, path), { recursive: true });
  }));
  manifest.magpie.options = { pagePort };
  manifest.magpie.page.service.port = pagePort;
  await writeFile(join(pluginDir, "package.json"), JSON.stringify(manifest));
  await symlink(join(sourceDir, "node_modules"), join(pluginDir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  await mkdir(join(pluginDir, "test", "fixtures"), { recursive: true });
  await copyFile(join(sourceDir, "test", "fixtures", "checkin.mjs"), join(pluginDir, "test", "fixtures", "checkin.mjs"));
}

async function pageToken() {
  const response = await fetch(serviceURL + "/", { redirect: "error", signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const token = /<meta name="page-token" content="([\w-]+)"/.exec(await response.text())?.[1];
  assert.ok(token, "standalone editor publishes a page token");
  secrets.add(token);
  return token;
}

async function configRequest(action: "get" | "set", token: string, body: JsonObject) {
  const response = await fetch(`${serviceURL}/api/config/${action}`, { method: "POST", redirect: "error", credentials: "omit",
    headers: { Origin: "null", "Content-Type": "application/json", "X-Page-Token": token },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200, `private configuration ${action} failed`);
  return await response.json() as { options: JsonObject; revision: string; registrationChanged?: boolean };
}

function rememberSecrets(value: unknown, privateField = false) {
  if (typeof value === "string") { if (privateField && value.trim()) secrets.add(value); return; }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) { for (const item of value) rememberSecrets(item, privateField); return; }
  for (const [name, item] of Object.entries(value)) {
    if (name === "headers" && item && typeof item === "object") {
      for (const header of Object.values(item)) rememberSecrets(header, true);
    } else rememberSecrets(item, /^(?:key|keys|apiKey|cred|balance_key|apiHash)$/.test(name));
  }
}

async function setOptions(options: { providers: Record<string, JsonObject>; global?: JsonObject; templates?: JsonObject }) {
  rememberSecrets(options);
  const token = await pageToken();
  const current = await configRequest("get", token, {});
  const saved = await configRequest("set", token, { options, revision: current.revision });
  assert.deepEqual(saved.options, JSON.parse(JSON.stringify(options)), "private configuration retains its original layers");
  assert.notEqual(saved.revision, current.revision);
  await command(["plugin", "options", pluginDir, JSON.stringify({ pagePort })]);
  await command(["plugin", "off", pluginDir]);
  await command(["plugin", "on", pluginDir]);
  expectedProviders = Object.entries(options.providers).filter(([, config]) => config.enabled !== false).map(([id]) => id);
}

async function waitService(signal?: AbortSignal) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (service && (service.exitCode !== null || service.signalCode !== null)) throw new Error(`standalone service exited: ${logs}`);
    try {
      const connection = JSON.parse(await readFile(connectionPath, "utf8"));
      assert.equal(connection.port, pagePort, "host loading must retain the explicitly configured connection port");
      secrets.add(connection.token);
      const response = await fetch(serviceURL + "/internal/health", { redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(500), ...(signal ? [signal] : [])]) });
      if (response.status === 200) {
        assert.deepEqual(await response.json(), { service: "advanced-provider", version: serviceVersion });
        return;
      }
      await response.body?.cancel();
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof TypeError) && (error as NodeJS.ErrnoException).code !== "ENOENT" && (error as Error).name !== "TimeoutError") throw error;
    }
    await delay(100, undefined, { signal });
  }
  throw new Error(`standalone service did not become ready: ${logs}`);
}

function serviceCommand(args: string[]) {
  const { promise, resolve: resolveCommand, reject } = Promise.withResolvers<void>();
  const child = spawn(bun, [join(pluginDir, "src", "service.ts"), ...args], { env, cwd: pluginDir, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => output += chunk);
  child.stderr.on("data", (chunk) => output += chunk);
  const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
  child.once("error", (error) => { clearTimeout(timer); reject(error); });
  child.once("exit", (code) => { clearTimeout(timer); code === 0 ? resolveCommand() : reject(new Error(`service command failed: ${output}`)); });
  return promise;
}

async function stopService() {
  let connection: { port: number };
  try { connection = JSON.parse(await readFile(connectionPath, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; else return; }
  // Cleanup follows only this sandbox's published instance, even if a failed
  // port assertion is the reason the matrix is unwinding.
  const publishedURL = `http://127.0.0.1:${connection.port}`;
  // A crash may leave discovery metadata behind; it is not proof of a running
  // service, and cleanup must not replace the original failure with --stop's.
  let listening = true;
  try {
    const health = await fetch(publishedURL + "/internal/health", { redirect: "error", signal: AbortSignal.timeout(500) });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { service: "advanced-provider", version: serviceVersion });
  } catch (error) {
    if (((error as Error).cause as NodeJS.ErrnoException)?.code !== "ECONNREFUSED") throw error;
    listening = false;
  }
  try { if (listening) await serviceCommand(["--stop"]); }
  finally {
    if (service && serviceExit) {
      const child = service;
      const kill = setTimeout(() => child.kill("SIGKILL"), 12000);
      const [code, signal] = await serviceExit;
      clearTimeout(kill);
      service = undefined; serviceExit = undefined;
      assert.equal(code, 0, `standalone service exited with ${code ?? signal}`);
    }
  }
  // The CLI returns after 202; wait for the remote listener and lock to close.
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(publishedURL + "/internal/health", { signal: AbortSignal.timeout(500), redirect: "error" });
      await response.body?.cancel();
    } catch (error) {
      if (((error as Error).cause as NodeJS.ErrnoException)?.code === "ECONNREFUSED") return;
      throw error;
    }
    await delay(100);
  }
  throw new Error("standalone service did not stop");
}

async function startService() {
  service = spawn(bun, [join(pluginDir, "src", "service.ts"), `--port=${pagePort}`], { env, cwd: pluginDir, stdio: ["pipe", "pipe", "pipe"] });
  const exited = Promise.withResolvers<[number | null, NodeJS.Signals | null]>();
  serviceExit = exited.promise;
  service.once("error", exited.reject);
  service.once("exit", (code, signal) => exited.resolve([code, signal]));
  serviceExit.catch(() => {});
  service.stdout.on("data", (chunk) => logs += chunk);
  service.stderr.on("data", (chunk) => logs += chunk);
  try { await waitService(); }
  catch (error) {
    if (service.exitCode === null && service.signalCode === null) service.kill("SIGKILL");
    await serviceExit.catch(() => {});
    service = undefined; serviceExit = undefined;
    throw error;
  }
}

async function restartService() {
  await stopService();
  await startService();
}

async function assertPrivateHostState() {
  const text = await readFile(join(sandbox, ".config/magpie/plugin-auth.json"), "utf8");
  const accounts: Accounts = JSON.parse(text);
  assert.ok(Object.values(accounts).every(({ key }) => typeof key === "string" && /^advanced-provider:[^:]+:[^:]+$/.test(key)), "host accounts contain only non-secret service references");
  for (const secret of secrets) {
    assert.ok(!text.includes(secret), "host auth state must not contain private service credentials or headers");
    assert.ok(!logs.includes(secret), "host and service logs must not contain private service credentials or headers");
  }
  return accounts;
}

async function stopGateway() {
  if (!gateway) return;
  if (gateway.pid !== undefined && gateway.exitCode === null && gateway.signalCode === null) {
    gateway.kill("SIGTERM");
    const kill = setTimeout(() => gateway!.kill("SIGKILL"), 3000);
    await once(gateway, "exit"); clearTimeout(kill);
  }
  // As with short-lived CLI commands, a plugin may retain the gateway's pipes.
  (gateway.stdout as Socket).unref?.(); (gateway.stderr as Socket).unref?.();
  gateway = undefined;
}

async function startGateway() {
  gatewayError = undefined;
  gateway = spawn(magpie, ["serve", ...(browserOnly ? [`--web=127.0.0.1:${webPort}`] : [])], { env, stdio: ["pipe", "pipe", "pipe"] });
  gateway.once("error", (error) => { gatewayError = error; });
  gateway.stdout.on("data", (b) => logs += b); gateway.stderr.on("data", (b) => logs += b);
  await waitGateway();
}

async function waitGateway(signal?: AbortSignal, providers = expectedProviders) {
  assert.ok(gateway, "gateway must already be running");
  for (let i = 0; i < 100; i++) {
    signal?.throwIfAborted();
    if (gatewayError) throw gatewayError;
    if (gateway.exitCode !== null || gateway.signalCode !== null) throw new Error(`gateway exited: ${logs}`);
    try {
      const res = await fetch(`http://${addr}/v1/models`, { headers: { authorization: "Bearer magpie" },
        signal: AbortSignal.any([AbortSignal.timeout(500), ...(signal ? [signal] : [])]) });
      // Catalogs can survive a host reload. Inference below, not this catalog,
      // proves that the replacement host actually acquired a usable service.
      if (res.ok) {
        const models: { id: string }[] = (await res.json()).data ?? [];
        if (providers.length ? providers.every((id) => models.some((model) => model.id.startsWith(id + "/")))
          : !models.some((model) => expectedProviders.some((id) => model.id.startsWith(id + "/")))) return;
      } else await res.body?.cancel();
    } catch { signal?.throwIfAborted(); }
    await delay(100, undefined, { signal });
  }
  assert.fail(`gateway did not become ready: ${logs}`);
}

async function lifecycleSnapshot() {
  const connection = JSON.parse(await readFile(connectionPath, "utf8")) as { port: number; token: string };
  assert.equal(connection.port, pagePort);
  secrets.add(connection.token);
  const response = await fetch(serviceURL + "/internal/manifest", { headers: { "X-Service-Token": connection.token },
    redirect: "error", signal: AbortSignal.timeout(5000) });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const manifest = JSON.parse(text) as { registrationRevision: string };
  assert.equal(typeof manifest.registrationRevision, "string");
  return { token: connection.token, registrationRevision: manifest.registrationRevision };
}

async function lifecycleInference(signal?: AbortSignal) {
  const ready = AbortSignal.any([AbortSignal.timeout(18000), ...(signal ? [signal] : [])]);
  for (;;) {
    const response = await fetch(`http://${addr}/v1/responses`, { method: "POST",
      headers: { authorization: "Bearer magpie", "content-type": "application/json" },
      body: JSON.stringify({ model: "lifecycle_a/test", input: "lifecycle inference", store: false, stream: false }), signal: ready });
    const text = await response.text();
    // The gateway keeps cached models while its new host is starting. A stale
    // catalog can briefly route without the retired host's authentication hook.
    if (response.status === 503 || response.status === 403 && text.includes("服务令牌无效")) {
      await delay(100, undefined, { signal: ready });
      continue;
    }
    assert.equal(response.status, 200, text);
    assert.match(text, /native reply/);
    assert.equal(upstreamCredentials.at(-1), "Bearer local-lifecycle-key");
    return;
  }
}

async function waitServiceGone() {
  // 插件停用后网关可能先经过宿主切换退避才停止旧宿主；最后一个租约关闭后
  // 受管服务还要经过空闲宽限期（10 秒）才停止。
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    let absent = false, refused = false;
    try { await readFile(connectionPath, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; absent = true; }
    try {
      const response = await fetch(serviceURL + "/internal/health", { redirect: "error", signal: AbortSignal.timeout(500) });
      await response.body?.cancel();
    } catch (error) {
      refused = ((error as Error).cause as NodeJS.ErrnoException)?.code === "ECONNREFUSED";
      if (!refused && (error as Error).name !== "TimeoutError") throw error;
    }
    if (absent && refused) return;
    await delay(100);
  }
  assert.fail("managed service must release its listener and remove discovery after the last host lease closes and the idle grace ends");
}

async function reloadLifecycle(previous: LifecycleSnapshot, stillOpen: () => void = () => {}) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error("managed host reload timed out")), 30000);
  // plugin options 变化会让 Magpie 替换插件宿主。重载沿用正在运行的服务，
  // 令牌和注册版本都不变；用真实推理确认新宿主已经接管。
  const replacement = (async () => {
    lifecyclePagePort = typeof lifecyclePagePort === "number" ? String(pagePort) : pagePort;
    await command(["plugin", "options", pluginDir, JSON.stringify({ pagePort: lifecyclePagePort })], "", 0, abort.signal);
    await waitGateway(abort.signal);
    await lifecycleInference(abort.signal);
    await waitService(abort.signal);
    return await lifecycleSnapshot();
  })();
  try {
    const next = await replacement;
    assert.deepEqual(next, previous, "host reload adopts the running managed service: token and registration stay the same");
    stillOpen();
    return next;
  } finally {
    clearTimeout(timer);
    abort.abort();
    await replacement.catch(() => {});
  }
}

async function pageRestartManaged(previous: LifecycleSnapshot) {
  const editor = await pageToken();
  const response = await fetch(serviceURL + "/api/service/restart", { method: "POST", redirect: "error", credentials: "omit",
    headers: { origin: serviceURL, "content-type": "application/json", "x-page-token": editor }, body: "{}", signal: AbortSignal.timeout(5000) });
  const text = await response.text();
  assert.equal(response.status, 202, text);
  assert.deepEqual(JSON.parse(text), { accepted: true });
  const deadline = Date.now() + 20000;
  let next: LifecycleSnapshot | undefined;
  while (Date.now() < deadline) {
    try {
      const candidate = await lifecycleSnapshot();
      if (candidate.token !== previous.token) { next = candidate; break; }
    } catch { /* 服务重启期间连接文件与清单短暂不可用 */ }
    await delay(100);
  }
  assert.ok(next, "page restart spawns a replacement service with a fresh token");
  assert.notEqual(next.registrationRevision, previous.registrationRevision);
  assert.notEqual(await pageToken(), editor, "page restart rotates the editor page token");
  await lifecycleInference();
  return next;
}

async function holdLifecycleStream() {
  lifecycleStreamStarted = Promise.withResolvers<{ closed: Promise<void> }>();
  lifecycleStreamClosed = false;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error("held lifecycle SSE did not open")), 10000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let finished: Promise<void> | undefined;
  let downstreamClosed = false;
  const close = async () => {
    abort.abort();
    await finished;
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
  };
  try {
    const response = await fetch(`http://${addr}/v1/responses`, { method: "POST",
      headers: { authorization: "Bearer magpie", "content-type": "application/json" },
      body: JSON.stringify({ model: "lifecycle_b/test", input: "hold old host open", store: false, stream: true }), signal: abort.signal });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let firstEvent = "";
    while (!firstEvent.includes("\n\n")) {
      const part = await reader.read();
      assert.equal(part.done, false, "held SSE must emit an event without completing");
      firstEvent += decoder.decode(part.value, { stream: true });
    }
    assert.match(firstEvent, /response.created/);
    const upstreamHeld = await lifecycleStreamStarted.promise;
    finished = (async () => {
      try { while (!(await reader!.read()).done) {} }
      catch { /* Forced replacement may fail or end the old SSE. Both retire it. */ }
      finally { downstreamClosed = true; }
    })();
    return { closed: [upstreamHeld.closed, finished],
      assertOpen() {
        assert.equal(lifecycleStreamClosed, false, "upstream remains active across host reload");
        assert.equal(downstreamClosed, false, "old host stream remains open across host reload");
      }, close };
  } catch (error) {
    await close();
    throw error;
  } finally { clearTimeout(timer); }
}

async function testLifecycle() {
  const providers = {
    lifecycle_a: { protocol: "responses", baseURL: `${upstreamURL}/v1`, key: { id: "main", key: "local-lifecycle-key", cred: "lifecycle-checkin" },
      models: ["test"], balance: false, http1Only: true, stateDir: join(sandbox, "lifecycle-a-state") },
    lifecycle_b: { protocol: "responses", baseURL: `${upstreamURL}/lifecycle-hold/v1`, key: { id: "main", key: "local-lifecycle-key-b" },
      models: ["test"], balance: false, http1Only: true, stateDir: join(sandbox, "lifecycle-b-state") },
  };
  // setOptions deliberately exercises CLI options/off/on only while the
  // explicitly independent service makes extra short-lived hosts harmless.
  await setOptions({ providers });
  const independent = await lifecycleSnapshot(), editor = await pageToken();
  await startGateway();
  await lifecycleInference();
  lifecyclePagePort = String(pagePort);
  await command(["plugin", "options", pluginDir, JSON.stringify({ pagePort: lifecyclePagePort })]);
  await waitGateway();
  await lifecycleInference();
  assert.deepEqual(await lifecycleSnapshot(), independent, "manual service survives an options reload unchanged");
  assert.equal(await pageToken(), editor, "direct editor remains usable across host reload");
  await command(["plugin", "off", pluginDir]);
  await waitGateway(undefined, []);
  assert.deepEqual(await lifecycleSnapshot(), independent, "plugin off cannot retire a manual service");
  assert.equal(await pageToken(), editor, "direct editor remains usable while plugin is off");
  await command(["plugin", "on", pluginDir]);
  await waitGateway();
  await lifecycleInference();
  assert.deepEqual(await lifecycleSnapshot(), independent, "manual service survives off/on unchanged");
  assert.equal(await pageToken(), editor);
  await stopGateway();
  await stopService();
  await waitServiceGone();
  console.log("PASS: manual service preserves token, registration and direct editor across real host options reload and off/on.");

  await startGateway();
  await waitService();
  await lifecycleInference();
  let managed = await lifecycleSnapshot();
  assert.notEqual(managed.token, independent.token);
  console.log("PASS: real production host automatically starts a managed service with persisted provider configuration.");

  const stream = await holdLifecycleStream();
  try {
    stream.assertOpen();
    assert.deepEqual(await lifecycleSnapshot(), managed, "slot zero and the nonzero slot share one live managed instance");
    stream.assertOpen();
    console.log("PASS: slot zero inference and nonzero-slot SSE both use the same managed service.");
    managed = await reloadLifecycle(managed, () => stream.assertOpen());
    assert.deepEqual(await lifecycleSnapshot(), managed, "host reload keeps the adopted managed service");
    console.log("PASS: overlapping real host reload adopts the running managed service and keeps its token, registration and live SSE open.");
  } finally { await stream.close(); }

  for (let reload = 0; reload < 2; reload++) {
    managed = await reloadLifecycle(managed);
    assert.deepEqual((await configRequest("get", await pageToken(), {})).options, { providers }, "consecutive reloads preserve private providers");
  }
  console.log("PASS: two consecutive real host reloads adopt the same managed service and retain both providers.");

  managed = await pageRestartManaged(managed);
  assert.deepEqual((await configRequest("get", await pageToken(), {})).options, { providers }, "page restart preserves private providers");
  console.log("PASS: page restart respawns the managed service, rotates tokens and host auto-reconnect keeps inference working.");

  await command(["plugin", "off", pluginDir]);
  await waitGateway(undefined, []);
  await waitServiceGone();
  console.log("PASS: plugin off releases the last real host lease, listener and discovery.");
  await command(["plugin", "on", pluginDir]);
  await waitGateway();
  await lifecycleInference();
  await waitService();
  const reenabled = await lifecycleSnapshot();
  assert.notEqual(reenabled.token, managed.token);
  assert.notEqual(reenabled.registrationRevision, managed.registrationRevision);
  assert.deepEqual((await configRequest("get", await pageToken(), {})).options, { providers });
  console.log("PASS: plugin on starts a fresh managed service and restores saved-provider inference.");
  await stopGateway();
  await waitServiceGone();
  console.log("PASS: gateway exit releases the final host lease; no managed service listener or discovery remains.");
}

const messages = Array.from({ length: 8 }, (_, i) => [{ role: "user", content: `question ${i}: ${"history ".repeat(30)}` }, ...(i === 7 ? [] : [{ role: "assistant", content: `answer ${i}` }])]).flat();
async function request(path: string, body: JsonObject | FormData, headers: Record<string, string> = {}, expectedStatus: ExpectedStatus = 200) {
  let response;
  try {
    const multipart = body instanceof FormData;
    response = await fetch(`http://${addr}/v1/${path}`, { method: "POST",
      headers: { ...headers, authorization: "Bearer magpie", ...(!multipart && { "content-type": "application/json" }) },
      body: multipart ? body : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  } catch (error) {
    throw new Error(`Gateway ${path} request failed (expected ${expectedStatus}; recent compaction attempts: ${compactionAttempts.slice(-12).join(", ")}): ${(error as Error).message}`, { cause: error });
  }
  const text = await response.text();
  if (Array.isArray(expectedStatus)) assert.ok(expectedStatus.includes(response.status), `Unexpected status ${response.status}: ${text}`);
  else assert.equal(response.status, expectedStatus, text);
  return text;
}

async function configure(overrides: SessionOptions = {}) {
  await setOptions({ global: { balance: false }, providers: { session: {
    key: "local-session-key", baseURL: `${upstreamURL}/v1`, models: ["test"], stateDir: join(sandbox, "session-state"), http1Only: true,
    maxMessages: 4, enablePack: true, headers: { "session-id": "codex-integration-client", "thread-id": "codex-integration-client" }, ...overrides,
  }, ...(overrides.summary?.provider === "summary-helper" ? { "summary-helper": {
    protocol: "chat", baseURL: `${upstreamURL}/summary-api/v1`, key: "local-summary-key", models: { small: { id: "small-actual" } }, http1Only: true,
  } } : {}) } });
}

async function testSessions() {
  await configure();
  // The package registers only its Provider; no gateway request hooks or
  // JavaScript middleware should be loaded alongside it.
  await startGateway();
  const installed: PluginListing = JSON.parse(await command(["plugin", "list", "--json"]));
  assert.deepEqual(installed.loaded.find((p) => p.spec === pluginDir)!.provides, ["session"]);
  assert.equal(Object.keys(installed.middleware ?? {}).length, 0);
  const native: ResponseBody = JSON.parse(await request("responses", { model: "session/test", input: messages, stream: false, instructions: "keep system" }));
  assert.equal(native.output.flatMap((item) => item.content ?? []).map((part) => part.text ?? "").join(""), "native reply");
  assert.deepEqual(compactionAttempts, ["trigger"], "Held-open completed SSE must not trigger a fallback");
  assert.equal(upstreamRequests.at(-1)!.input[0].type, "compaction");
  assert.ok(upstreamRequests.at(-1)!.input.length <= 4);
  assert.equal(upstreamRequests.at(-1)!.instructions, "keep system");

  const loop = [{ role: "user", content: "Complete a long coding task." }, ...Array.from({ length: 100 }, (_, i) => [
    { type: "function_call", call_id: `loop_${i}`, name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: `loop_${i}`, output: `result ${i}` },
  ]).flat()];
  const loopTools = [{ type: "function", name: "read", parameters: { type: "object", properties: {} } }];
  const clientId = "codex-integration-client";
  const sessionHeaders = { "session-id": clientId, "thread-id": clientId };
  await request("responses", { model: "session/test", input: loop, tools: loopTools, prompt_cache_key: clientId, store: false, stream: false }, sessionHeaders);
  assert.equal(upstreamRequests.at(-1)!.input[0].type, "compaction");
  assert.ok(upstreamRequests.at(-1)!.input.length <= 4);
  assert.deepEqual(upstreamRequests.at(-1)!.input.slice(-2), loop.slice(-2));
  const mappedId = upstreamSessions.at(-1)!.id;
  assert.equal(mappedId, clientId, "compression alone preserves the client session ID");
  assert.equal(upstreamSessions.at(-1)!.cacheKey, clientId);
  assert.deepEqual(compactSessions.at(-1), { id: mappedId, cacheKey: clientId });
  const beforeReplay = compactCalls;
  await stopGateway();
  await startGateway();
  await request("responses", { model: "session/test", input: loop, tools: loopTools, prompt_cache_key: clientId, store: false, stream: true }, sessionHeaders);
  assert.equal(compactCalls, beforeReplay, "real Magpie full-history replay reuses native compaction");
  assert.equal(upstreamRequests.at(-1)!.input[0].type, "compaction");
  assert.equal(upstreamSessions.at(-1)!.id, mappedId, "upstream session mapping survives a real host restart");
  await stopGateway();
  await restartService();
  await startGateway();
  await request("responses", { model: "session/test", input: loop, tools: loopTools, prompt_cache_key: clientId, store: false, stream: false }, sessionHeaders);
  assert.equal(compactCalls, beforeReplay, "persisted compaction survives an independent service restart");
  assert.equal(upstreamSessions.at(-1)!.id, mappedId, "service restart preserves the durable session mapping");
  await request("responses", { model: "session/test", input: [...loop,
    { type: "function_call", call_id: "next_batch", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "next_batch", output: "next result" }],
  tools: loopTools, prompt_cache_key: clientId, store: false, stream: false }, sessionHeaders);
  assert.equal(upstreamSessions.at(-1)!.id, mappedId, "another compaction still preserves session identity");
  assert.equal(upstreamSessions.at(-1)!.cacheKey, clientId);

  // Use different histories so successful prefix caches cannot skip a stage.
  const fallbackInput = (label: string) => [{ ...messages[0], content: label }, ...messages.slice(1)];
  rejectTrigger = true;
  let attemptStart = compactionAttempts.length;
  await request("responses", { model: "session/test", input: fallbackInput("standalone fallback"), stream: false });
  assert.deepEqual(compactionAttempts.slice(attemptStart), ["trigger", "compact"]);
  assert.equal(upstreamRequests.at(-1)!.input[0].encrypted_content, "standalone-opaque-context");
  rejectCompact = true;
  attemptStart = compactionAttempts.length;
  await request("responses", { model: "session/test", input: fallbackInput("summary fallback"), stream: false });
  assert.deepEqual(compactionAttempts.slice(attemptStart), ["trigger", "compact", "summary"]);
  assert.match(JSON.stringify(upstreamRequests.at(-1)!.input), /Summary from provider model/);
  assert.doesNotMatch(JSON.stringify(upstreamRequests.at(-1)!.input), /original_messages_json/);
  // Recompress a cached encrypted prefix without replaying its original history.
  for (const fallback of ["summary", "pack"]) {
    rejectTrigger = rejectCompact = rejectProviderSummary = false;
    const input = fallbackInput(`encrypted cache ${fallback}`);
    await request("responses", { model: "session/test", input, store: false, stream: false });
    const sealed = upstreamRequests.at(-1)!.input.find((item) => item.type === "compaction");
    assert.ok(sealed);
    rejectTrigger = rejectCompact = true;
    rejectProviderSummary = fallback === "pack";
    const extended = [...input, ...Array.from({ length: 3 }, (_, i) => [
      { role: "assistant", content: `follow-up answer ${i}` }, { role: "user", content: `follow-up question ${i}` },
    ]).flat()];
    const payload = { model: "session/test", input: extended, store: false, stream: false };
    const start = compactionAttempts.length;
    await request("responses", payload);
    assert.deepEqual(compactionAttempts.slice(start), ["trigger", "compact", "summary"]);
    assert.deepEqual(providerSummaries.at(-1)!.input.find((item) => item.type === "compaction"), sealed);
    assert.doesNotMatch(JSON.stringify(providerSummaries.at(-1)!.input), new RegExp(`encrypted cache ${fallback}`));
    if (fallback === "pack") assert.deepEqual(upstreamRequests.at(-1)!.input[0], sealed);
    else assert.match(JSON.stringify(upstreamRequests.at(-1)!.input), /Summary from provider model/);
    const attempts = compactionAttempts.length;
    await stopGateway(); await startGateway();
    await request("responses", payload);
    assert.equal(compactionAttempts.length, attempts, "fallback prefix survives a real host restart");
  }
  rejectTrigger = rejectCompact = true;
  rejectProviderSummary = true;
  await stopGateway(); await configure({ enablePack: false }); await startGateway();
  const beforeFailure = upstreamRequests.length;
  attemptStart = compactionAttempts.length;
  const failed = await request("responses", { model: "session/test", input: fallbackInput("all compaction methods fail"), stream: false }, {}, 422);
  assert.deepEqual(compactionAttempts.slice(attemptStart), ["trigger", "compact", "summary"], "Exhausted policy must not trigger host retries");
  assert.match(failed, /compaction_failed/); assert.match(failed, /trigger unavailable/);
  assert.match(failed, /compact endpoint unavailable/); assert.match(failed, /provider summary unavailable/);
  assert.equal(upstreamRequests.length, beforeFailure, "All failures must stop before inference");
  rejectTrigger = rejectCompact = rejectProviderSummary = false;
  await stopGateway(); await configure(); await startGateway();

  const first = JSON.parse(await request("responses", { model: "session/test", input: "first", stream: false }));
  const second = JSON.parse(await request("responses", { model: "session/test", input: "second", previous_response_id: first.id, stream: false }));
  const beforeSession = compactCalls;
  const third: ResponseBody = JSON.parse(await request("responses", { model: "session/test", input: "third", previous_response_id: second.id, stream: false }));
  // Magpie expands known response IDs before invoking Provider plugins.
  // The client continues by ID; the Provider receives and compacts history.
  assert.equal(third.output.flatMap((item) => item.content ?? []).map((part) => part.text ?? "").join(""), "native reply");
  assert.equal(compactCalls, beforeSession + 1);
  assert.equal(compactCredentials.at(-1), "Bearer local-session-key");
  assert.equal(upstreamRequests.at(-1)!.previous_response_id, undefined);
  assert.equal(upstreamRequests.at(-1)!.input[0].type, "compaction");
  const sessionStream = await request("responses", { model: "session/test", input: "fourth", previous_response_id: third.id, stream: true });
  assert.match(sessionStream, /response.completed/);
  assert.match(sessionStream, /native reply/);

  await request("responses", { model: "session/test", conversation: "conv_integration", input: "first", stream: false });
  await request("responses", { model: "session/test", conversation: "conv_integration", input: "second", stream: false });
  const conversation = JSON.parse(await request("responses", { model: "session/test", conversation: "conv_integration", input: "third", stream: false }));
  assert.equal(conversation.conversation.id, "conv_integration");
  assert.notEqual(upstreamRequests.at(-1)!.conversation, "conv_integration");
  const translated = JSON.parse(await request("chat/completions", { model: "session/test", messages, stream: false }));
  assert.equal(translated.choices[0].message.content, "native reply");
  assert.ok(upstreamRequests.at(-1)!.input.length <= 4);
  await stopGateway();
  await startGateway();
  const resumed: ResponseBody = JSON.parse(await request("responses", { model: "session/test", previous_response_id: third.id, input: "after gateway restart", stream: false }));
  assert.equal(resumed.output.flatMap((item) => item.content ?? []).map((part) => part.text ?? "").join(""), "native reply");
  const resumedConversation = JSON.parse(await request("responses", { model: "session/test", conversation: "conv_integration", input: "after restart", stream: false }));
  assert.equal(resumedConversation.conversation.id, "conv_integration");

  await stopGateway();
  await configure({ maxMessages: 6, summary: { provider: "summary-helper", model: "small", prompt: "自定义摘要提示词：保留任务与待办，只输出摘要。" } });
  rejectTrigger = rejectCompact = true;
  await startGateway();
  const summarized: ResponseBody = JSON.parse(await request("responses", { model: "session/test", input: messages, stream: false }));
  assert.equal(summarized.output.flatMap((item) => item.content ?? []).map((part) => part.text ?? "").join(""), "native reply");
  assert.ok(upstreamRequests.at(-1)!.input.length <= 6);
  assert.match(JSON.stringify(upstreamRequests.at(-1)!.input), /Summary from internal model/);
  assert.equal(summaryCalls, 1);
  await request("chat/completions", { model: "plain/test", messages, stream: false });
  assert.equal(upstreamRequests.at(-1)!.messages.length, messages.length);
  assert.equal(summaryCalls, 1, "other providers are unaffected");
  const stream = await request("responses", { model: "session/test", input: messages, stream: true });
  assert.match(stream, /native reply/); assert.match(stream, /response.completed/);
  assert.equal(summaryCalls, 1, "identical full-history requests reuse the successful summary prefix");
  rejectSummary = true;
  await request("responses", { model: "session/test", input: [{ ...messages[0], content: "different uncached history" }, ...messages.slice(1)], stream: false });
  assert.match(JSON.stringify(upstreamRequests.at(-1)!.input), /original_messages_json/);

  await stopGateway();
  await configure({ maxMessages: 6 });
  rejectTrigger = rejectCompact = rejectProviderSummary = true;
  await startGateway();
  const toolTail = [
    { type: "function_call", call_id: "call_local", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "call_local", output: "tool result retained" },
  ];
  const tools = [{ type: "function", name: "read", parameters: { type: "object", properties: {} } }];
  const beforePack = summaryCalls;
  await request("responses", { model: "session/test", input: [...messages, ...toolTail], tools, stream: false });
  const packed = upstreamRequests.at(-1)!;
  assert.ok(packed.input.length <= 6);
  assert.match(JSON.stringify(packed.input[0]), /original_messages_json/);
  assert.deepEqual(packed.input.slice(-2), toolTail);
  assert.equal(packed.tools[0].name, "read");
  assert.equal(summaryCalls, beforePack, "default summary uses the provider endpoint, not the external service");
  assert.deepEqual(compactionAttempts.slice(-3), ["trigger", "compact", "summary"]);
  rejectTrigger = rejectCompact = rejectProviderSummary = false;
  await stopGateway();
  // Each native compaction and its inference consume the two calls together.
  const postCompactionInput = "继续检查 {n}。";
  await configure({ maxMessages: 4, maxRequests: 2, postCompactionInput, postCompactionEvents: ["compaction", "sessionRotation"] });
  await startGateway();
  const beforeCount = compactSessions.length;
  for (let i = 0; i < 4; i++) {
    const afterTool = i % 2 === 1;
    const input = fallbackInput(`rotation ${i}`);
    const history = afterTool ? [...input.slice(0, -1), ...toolTail] : input;
    await request("responses", { model: "session/test", input: history, tools, prompt_cache_key: `rotation-key-${i}`, store: false, stream: afterTool });
    const sent = upstreamRequests.at(-1)!.input;
    assert.ok(sent.length <= 4);
    assert.equal(sent.filter((item: JsonObject) => item.content === postCompactionInput).length, afterTool ? 1 : 0);
    assert.deepEqual(sent.at(-1), afterTool ? { role: "user", content: postCompactionInput } : input.at(-1));
  }
  const rotated = upstreamSessions.slice(-4).map((row) => row.id);
  assert.notEqual(rotated[0], clientId, "the existing session already consumed its budget");
  assert.deepEqual(compactSessions.slice(beforeCount).map((row) => row.id), rotated);
  assert.equal(new Set(rotated).size, 4);
  assert.deepEqual(upstreamSessions.slice(-4).map((row) => row.cacheKey), rotated);
  await stopGateway();
  await configure({ maxMessages: undefined, maxRequests: 1, postCompactionInput, postCompactionEvents: ["sessionRotation"] });
  await startGateway();
  const beforeRotationOnly = compactionAttempts.length;
  for (let i = 0; i < 2; i++) {
    await request("responses", { model: "session/test", input: fallbackInput(`rotation-only ${i}`), prompt_cache_key: "rotation-only-key", store: false, stream: i === 1 });
    assert.equal(upstreamRequests.at(-1)!.input.length, messages.length + 1);
    assert.deepEqual(upstreamRequests.at(-1)!.input.at(-1), { role: "user", content: postCompactionInput });
  }
  assert.equal(compactionAttempts.length, beforeRotationOnly);
  assert.notEqual(upstreamSessions.at(-1)!.id, upstreamSessions.at(-2)!.id);
  await stopGateway();

  const handoffId = "handoff-requests";
  const send = async (id: string, input: JsonObject[], stream = false) => {
    const reply = await request("responses", { model: "session/test", input, tools, session_id: id,
      metadata: { session_id: id }, prompt_cache_key: id, store: false, stream }, { "session-id": id });
    assert.match(reply, /native reply/);
    if (stream) assert.match(reply, /response.completed/);
    const session = upstreamSessions.at(-1)!;
    const body = upstreamRequests.at(-1)!;
    assert.ok(session.id);
    assert.equal(body.session_id, session.id);
    assert.equal(body.metadata.session_id, session.id);
    assert.equal(session.cacheKey, session.id);
    return { id: session.id, input: body.input };
  };
  await configure({ headers: {}, maxMessages: 0, enablePack: false,
    handoff: { enabled: true, requestThreshold: 2, tokenThreshold: 400, fallback: "pack" } });
  await startGateway();
  const short = messages.map(({ role }, index) => ({ role, content: `step ${index}` }));
  const initial = await send(handoffId, short.slice(0, 1));
  assert.equal(initial.id, handoffId);
  assert.equal((await send(handoffId, short.slice(0, 3))).id, initial.id);
  const pending = [...short, toolTail[0]];
  const beforeHandoff = providerSummaries.length;
  assert.equal((await send(handoffId, pending)).id, initial.id);
  assert.equal(providerSummaries.length, beforeHandoff);
  const completed = [...pending, toolTail[1]];
  const next = await send(handoffId, completed, true);
  assert.notEqual(next.id, initial.id);
  assert.equal(providerSummaries.length, beforeHandoff + 1);
  assert.match(providerSummaries.at(-1)!.input[0].content, /Prepare a handoff/);
  assert.equal(next.input[0].content, "Summary from provider model.");
  assert.deepEqual(next.input.slice(-2), toolTail);
  assert.equal((await send(handoffId, [...completed, { role: "user", content: "continue" }])).id, next.id);
  console.log("PASS: automatic request handoff waits for the tool result and maps the same client to the new session.");

  const tokenId = "handoff-tokens";
  assert.equal((await send(tokenId, messages.slice(0, 1))).id, tokenId);
  rejectProviderSummary = true;
  const beforeTokenHandoff = compactionAttempts.length;
  const fallback = await send(tokenId, messages);
  assert.notEqual(fallback.id, tokenId);
  assert.match(JSON.stringify(fallback.input[0]), /original_messages_json/);
  assert.deepEqual(fallback.input.at(-1), messages.at(-1));
  await stopGateway();
  await restartService();
  await startGateway();
  const replayed = await send(tokenId, messages, true);
  assert.equal(replayed.id, fallback.id);
  assert.deepEqual(replayed.input, fallback.input);
  assert.deepEqual(compactionAttempts.slice(beforeTokenHandoff), ["summary"]);
  rejectProviderSummary = false;
  await stopGateway();
  console.log("PASS: token handoff packs a failed summary once and reuses the result after host and service restart.");

  await configure({ headers: {}, maxMessages: 0,
    handoff: { enabled: true, mode: "agent", prepareRequests: 1, requestThreshold: 2 } });
  await startGateway();
  const agentId = "agent-client", offset = upstreamSessions.length, attempts = compactionAttempts.length;
  await send(agentId, short.slice(0, 5), true);
  assert.match(upstreamRequests.at(-1)!.instructions, /<HANDOFF\.md>/);
  await send(agentId, short.slice(0, 7));
  assert.doesNotMatch(upstreamRequests.at(-1)!.instructions ?? "", /<HANDOFF\.md>/);
  await stopGateway();
  await restartService();
  await startGateway();
  const agentThird = await send(agentId, short.slice(0, 9));
  assert.notEqual(agentThird.id, agentId);
  assert.deepEqual(agentThird.input, [short[0], { role: "assistant", content: "HANDOFF.md\nVerified the plan." }, ...short.slice(5, 9)]);
  const agentFourth = await send(agentId, short.slice(0, 11), true);
  assert.deepEqual(agentFourth.input, [...agentThird.input, ...short.slice(9, 11)]);
  assert.deepEqual(upstreamSessions.slice(offset).map(s => s.id), [agentId, agentId, agentThird.id, agentThird.id]);
  assert.equal(compactionAttempts.length, attempts);
  await stopGateway();
  console.log("PASS: Agent handoff through JSON/SSE and host restart uses A A B B with no extra inference.");
}

async function testMultiProvider() {
  const multi = { global: { balance: false }, providers: {
    compact_a: { name: "配置供应商 A", baseURL: `${upstreamURL}/v1`, key: "configured-key-a", models: ["test"], maxMessages: 6, enablePack: true, enableAlphaSearch: true, compactionNotice: true, diagnostics: true },
    compact_b: { name: "配置供应商 B", baseURL: `${upstreamURL}/v1`, apiKey: "configured-key-b", enablePack: false },
    chat_upstream: { protocol: "chat", baseURL: `${upstreamURL}/v1`, key: "configured-chat-key", models: ["chat-test"], maxMessages: 6, enablePack: false, compactionNotice: true },
    anthropic_upstream: { protocol: "anthropic", baseURL: `${upstreamURL}/v1`, key: "configured-anthropic-key", models: ["anthropic-test"], maxMessages: 6, enablePack: true, compactionNotice: true },
  } };
  await setOptions(multi);
  // Provider capability metadata comes from the running plugin host.
  await startGateway();
  const multiple: PluginListing = JSON.parse(await command(["plugin", "list", "--json"]));
  assert.deepEqual(multiple.loaded.find((p) => p.spec === pluginDir)!.provides.sort(), ["anthropic_upstream", "chat_upstream", "compact_a", "compact_b"]);
  assert.equal(multiple.providers.find((provider) => provider.id === "compact_a")?.searches, true, "Magpie must register the provider as supporting native search");
  assert.notEqual(multiple.providers.find((provider) => provider.id === "compact_b")?.searches, true);
  assert.ok(modelCredentials.includes("Bearer configured-key-b"), "omitted models fetched during plugin startup");
  const searchBody = { id: "native-search-session", model: "compact_a/test", input: [{ role: "user", content: "Find the latest release" }],
    commands: { search_query: [{ q: "current release" }], open: [{ ref_id: "https://example.com", lineno: 12 }] },
    settings: { external_web_access: true }, max_output_tokens: 2500 };
  const alpha = JSON.parse(await request("alpha/search", searchBody, { originator: "codex_cli_rs", "user-agent": "Codex test UA" }));
  if (nativeSearchRequests.length) {
    assert.equal(alpha.encrypted_output, "native-search-cipher");
    assert.deepEqual(nativeSearchRequests.at(-1)!.body.commands, searchBody.commands);
    assert.equal(nativeSearchRequests.at(-1)!.body.model, "test");
    assert.equal(nativeSearchRequests.at(-1)!.headers.authorization, "Bearer configured-key-a");
    console.log("PASS: Magpie forwards Codex alpha/search to the native upstream.");
  } else {
    assert.notEqual(alpha.encrypted_output, "native-search-cipher");
    assert.equal(typeof alpha.output, "string");
    if (process.env.REQUIRE_ALPHA_SEARCH === "1") throw new Error("Magpie registered native search, but its alpha/search gateway did not forward plugin providers");
    console.log("LIMITATION: Magpie registers searches:true, but alpha/search does not reach plugin providers; its fallback is not native search success.");
  }
  const noticeReply = await request("responses", { model: "compact_a/test", input: messages, stream: false });
  assert.match(noticeReply, /上下文已压缩/); assert.match(noticeReply, /native reply/);
  const diagnostics = Array.from(logs.matchAll(/\[magpie-advanced-provider\] (\{.*\})/g), (match) => JSON.parse(match[1]));
  assert.ok(diagnostics.some((event) => event.event === "planning" && event.compressionRequired));
  assert.ok(diagnostics.some((event) => event.event === "compaction_completed"));
  assert.doesNotMatch(JSON.stringify(diagnostics), /configured-key-a|native reply/);
  assert.equal(upstreamCredentials.at(-1), "Bearer configured-key-a");
  assert.ok(upstreamRequests.at(-1)!.input.length <= 6);
  const codexHeaders = { originator: "codex_cli_rs", "user-agent": "codex_cli_rs/1.0", "accept-encoding": "zstd,gzip",
    "x-codex-window-id": "window-1", "x-client-request-id": "request-1", "x-codex-turn-metadata": "{}",
    "x-oai-attestation": "gateway-attestation", "x-openai-actor-authorization": "gateway-only" };
  await request("responses", { model: "compact_b/test", input: messages, stream: false }, codexHeaders);
  const forwarded = upstreamWire.findLast(({ path }) => path === "/v1/responses")!.headers;
  for (const [name, value] of Object.entries(codexHeaders)) assert.equal(forwarded[name], value, name);
  assert.equal(forwarded.connection, undefined);
  assert.equal(upstreamCredentials.at(-1), "Bearer configured-key-b");
  assert.equal(upstreamRequests.at(-1)!.input.length, messages.length);
  const freshMessages = [{ ...messages[0], content: "Fresh history for streaming" }, ...messages.slice(1)];
  const noticeStream = await request("responses", { model: "compact_a/test", input: freshMessages, stream: true });
  assert.match(noticeStream, /上下文已压缩/); assert.match(noticeStream, /native reply/); assert.match(noticeStream, /response.completed/);
  const beforeNonResponses = compactionAttempts.length;
  const chat = await request("responses", { model: "chat_upstream/chat-test", input: messages, stream: false });
  assert.match(chat, /上下文已摘要/); assert.match(chat, /transparent reply/);
  assert.equal(messageRequests.at(-1)!.path, "/v1/chat/completions");
  assert.equal(messageRequests.at(-1)!.headers.authorization, "Bearer configured-chat-key");
  assert.ok(messageRequests.at(-1)!.body.messages.length <= 6);
  assert.match(JSON.stringify(messageRequests.at(-1)!.body.messages), /Summary from message model/);
  assert.equal(messageSummaries.at(-1)!.path, "/v1/chat/completions");
  const chatNoticeStream = await request("responses", { model: "chat_upstream/chat-test", input: freshMessages, stream: true });
  assert.match(chatNoticeStream, /上下文已摘要/); assert.match(chatNoticeStream, /transparent/); assert.match(chatNoticeStream, /response.completed/);
  rejectMessageSummary = true;
  const anthropic = await request("responses", { model: "anthropic_upstream/anthropic-test", input: messages, stream: true });
  assert.match(anthropic, /上下文已打包到/); assert.match(anthropic, /anthropic reply/); assert.match(anthropic, /response.completed/);
  assert.equal(messageRequests.at(-1)!.path, "/v1/messages");
  assert.equal(messageRequests.at(-1)!.headers["x-api-key"], "configured-anthropic-key");
  assert.equal(messageRequests.at(-1)!.headers.authorization, undefined);
  assert.equal(messageRequests.at(-1)!.headers["anthropic-version"], "2023-06-01");
  assert.ok(messageRequests.at(-1)!.body.messages.length <= 6);
  assert.match(JSON.stringify(messageRequests.at(-1)!.body.messages), /original_messages_json/);
  rejectMessageSummary = false;
  assert.equal(compactionAttempts.length, beforeNonResponses, "Message upstreams must never invoke native Responses compression");
  await stopGateway();
  multi.providers.compact_a.key = "rotated-key-a";
  // Reorder providers as well: export positions must not define identity.
  multi.providers = { compact_b: multi.providers.compact_b, compact_a: multi.providers.compact_a, chat_upstream: multi.providers.chat_upstream, anthropic_upstream: multi.providers.anthropic_upstream };
  await setOptions(multi);
  await startGateway();
  await request("responses", { model: "compact_a/test", input: "after key update", stream: false });
  assert.equal(upstreamCredentials.at(-1), "Bearer rotated-key-a");
  await request("responses", { model: "compact_b/test", input: "other key unchanged", stream: false });
  assert.equal(upstreamCredentials.at(-1), "Bearer configured-key-b");
}

async function testImages() {
  const mixed = { baseURL: `${upstreamURL}/v1`, key: "configured-key-a", balance: false, maxMessages: 6, enableImageReadTool: true,
    models: { normal: {}, private_text: { headers: { "x-private-model": "private-text-header" } }, test: {}, private_a: { id: "test", headers: { "x-private-model": "private-model-header-a" } },
      private_b: { id: "test", headers: { "x-private-model": "private-model-header-b" } },
      canvas: { modalities: { output: ["image"] }, headers: { "x-private-model": "private-image-header" } } } };
  await setOptions({ providers: { mixed } });
  await startGateway();
  const image = JSON.parse(await request("images/generations", { model: "mixed/canvas", prompt: "blue sky" }));
  assert.equal(image.data[0].b64_json, "aW1hZ2U=");
  assert.equal(upstreamWire.findLast(({ path }) => path === "/v1/images/generations")!.headers["x-private-model"], "private-image-header");
  const form = new FormData();
  form.set("model", "mixed/canvas");
  form.set("prompt", "add clouds");
  form.set("image", new Blob([editBytes], { type: "image/png" }), "sky.png");
  const edited = JSON.parse(await request("images/edits", form));
  assert.equal(edited.data[0].b64_json, "ZWRpdA==");
  assert.equal(upstreamWire.findLast(({ path }) => path === "/v1/images/edits")!.headers["x-private-model"], "private-image-header", "multipart edits restore the service-private model headers");
  const picture = { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", detail: "high" };
  const text = { type: "input_text", text: "Describe this image" };
  const input = [{ role: "user", content: [text, picture] }];
  assert.match(await request("responses", { model: "mixed/normal", input, stream: false }), /native reply/);
  const [user, call, result] = upstreamRequests.at(-1)!.input;
  assert.deepEqual(user.content, [text]);
  assert.equal(call.name, "view_image");
  assert.equal(result.type, "function_call_output");
  assert.equal(result.call_id, call.call_id);
  assert.deepEqual(result.output, [picture]);
  let count = upstreamWire.length;
  await request("responses", { model: "mixed/test", input: "ambiguous upstream model id", stream: false }, {}, 400);
  assert.equal(upstreamWire.length, count, "ambiguous model ids are rejected before reaching the upstream");
  for (const alias of ["a", "b"]) {
    count = upstreamWire.length;
    await request("responses", { model: `mixed/private_${alias}`, input: "ambiguous private model header alias", stream: false }, {}, 400);
    assert.equal(upstreamWire.length, count, "host-discarded alias markers cannot pick among distinct private headers");
  }
  assert.match(await request("responses", { model: "mixed/private_text", input: "unique private model header alias", stream: false }), /native reply/);
  assert.equal(upstreamWire.findLast(({ path }) => path === "/v1/responses")!.headers["x-private-model"], "private-text-header", "unique JSON model IDs restore service-private headers");
  for (const { headers } of upstreamWire) for (const name of ["x-service-token", "x-service-registration", "x-advanced-provider-model"]) {
    assert.equal(headers[name], undefined, `${name} must not leave the local service`);
  }
  await assertPrivateHostState();
  await stopGateway();
  console.log("PASS: Magpie Image through a mixed Responses provider, binary multipart edits, JSON/image private header recovery, ambiguous same-ID alias rejection without upstream calls, and no internal headers or secrets in host auth state.");
}

async function checkTelegramPage(binding: { id: string; apiId: number; apiHash: string }, previousToken?: string) {
  const url = `http://127.0.0.1:${pagePort}/`;
  const init = { signal: AbortSignal.timeout(10000), redirect: "error" } as const;
  // /v1/models may already have cached providers while Bun is starting.
  let page: Response;
  for (;;) {
    try { page = await fetch(url, init); break; }
    catch (error) {
      if (((error as Error).cause as NodeJS.ErrnoException)?.code !== "ECONNREFUSED") throw error;
      await delay(100, undefined, { signal: init.signal });
    }
  }
  assert.equal(page.status, 200);
  const html = await page.text();
  const token = /<meta name="page-token" content="([\w-]+)"/.exec(html)?.[1];
  assert.ok(token, "standalone service issues its page token");
  if (previousToken) assert.equal(token, previousToken, "gateway restart does not restart the service or rotate its page token");
  secrets.add(token);
  const scripts = Array.from(html.matchAll(/<script src="([^"]+)"/g), (match) => match[1]);
  for (const name of ["service-bridge.js", "telegram-config.js", "editor/app.js"]) assert.ok(scripts.includes(name), `missing ${name}`);
  await Promise.all(scripts.map(async (name) => {
    assert.match(name, /^(?:[\w.-]+\/)?[\w.-]+\.js$/);
    const script = await fetch(url + name, init);
    assert.equal(script.status, 200, name);
    assert.match(script.headers.get("content-type") ?? "", /javascript/i);
    assert.ok((await script.text()).length, `${name} must be nonempty`);
  }));
  const status = await fetch(url + "api/telegram/status", { ...init, method: "POST",
    headers: { Origin: "null", "Content-Type": "application/json", "X-Page-Token": token }, body: JSON.stringify(binding) });
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { state: "empty" });
  return token;
}

async function testCheckins() {
  await stopGateway();
  for (const secret of ["preset-panel-jwt", "preset-refresh-rotated", "omniai-panel-access", "omniai-refresh-rotated", "private-checkin-body", "private-checkin-error"]) secrets.add(secret);
  const binding = { id: "integration_personal", apiId: 12345, apiHash: "0123456789abcdef0123456789abcdef" };
  const telegramAccounts = { apiId: binding.apiId, apiHash: binding.apiHash, accounts: [binding.id] };
  const source = `
    if (ctx.credential !== "custom-panel-token") throw new Error("missing custom credential");
    const response = await ctx.fetch("/checkin", { method: "POST", headers: ctx.headers });
    if (!response.ok) throw new Error("private-checkin-error");
    return { outcome: "claimed", credit: (await response.json()).credit, message: ctx.id + " signed in" };
  `;
  const shared = { models: { test: {} }, baseURL: `${billingURL}/v1`, balance: false, http1Only: true, checkinCron: "0 0 31 2 *" };
  const providers = {
    checkin_code: { ...shared, key: { key: "checkin-code-key", cred: "custom-panel-token" }, checkin: { type: "code", source } },
    checkin_preset: { ...shared, key: { key: "preset-inference-secret", cred: "preset-refresh-seed" },
      headers: { cookie: "preset-inference-cookie" }, checkin: { type: "preset", preset: "xingchi" } },
    checkin_omniai: { ...shared, key: { key: "omniai-inference-secret", cred: "omniai-refresh-seed" },
      headers: { cookie: "omniai-inference-cookie" }, checkin: { type: "preset", preset: "omniai" } },
    checkin_module: { ...shared, key: { key: "checkin-module-key", cred: "module-panel-token" },
      checkin: { type: "module", source: relative(pluginDir, join(pluginDir, "test/fixtures/checkin.mjs")) } },
    checkin_telegram: { ...shared, key: { key: "telegram-inference-secret", cred: binding.id },
      checkin: { type: "code", source: `
        await ctx.telegram.getMessages("@integration_test_peer", 1);
        return { outcome: "done" };
      ` } },
    checkin_failed: { ...shared, key: { key: "checkin-private-key", cred: "failed-panel-token" },
      checkin: { type: "code", source: 'throw new Error("checkin-private-key private-checkin-body");' } },
    checkin_off: { ...shared, key: "checkin-off-key", checkin: false },
  } satisfies Record<string, ProviderConfig>;
  await setOptions({ global: { telegramAccounts }, providers });
  assert.equal(checkinRequests.length + presetRequests.length + omniaiRequests.length, 0, "registration must not execute checkin code or presets");
  await startGateway();
  const pageToken = await checkTelegramPage(binding);
  assert.equal(checkinRequests.length + presetRequests.length + omniaiRequests.length, 0, "future cron does not run during registration");
  async function run(providerId: string, token: string) {
    const current = await configRequest("get", token, {});
    const response = await fetch(serviceURL + "/api/checkin/run", { method: "POST", redirect: "error",
      headers: { Origin: "null", "Content-Type": "application/json", "X-Page-Token": token },
      body: JSON.stringify({ revision: current.revision, providerId, keyId: "key-1" }), signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200, `manual checkin ${providerId}`);
    return await response.json() as { outcome: string; message?: string; credit?: number };
  }
  const results = Object.fromEntries(await Promise.all(Object.keys(providers).filter(id => id !== "checkin_off")
    .map(async id => [id, await run(id, pageToken)])));
  const text = JSON.stringify(results);
  assert.equal(results.checkin_code.outcome, "claimed");
  assert.equal(results.checkin_module.outcome, "done");
  assert.equal(results.checkin_failed.outcome, "failed");
  assert.deepEqual(checkinRequests, [{ key: "checkin-code-key", method: "POST" }]);
  assert.equal(results.checkin_code.credit, 1.25);
  assert.equal(results.checkin_omniai.outcome, "claimed");
  assert.deepEqual(presetRequests.filter((row) => row.method === "POST").map((row) => row.path), [
    "/api/v1/auth/refresh", "/api/v1/user/checkin", "/api/v1/lottery/blind-box/open", "/api/v1/lottery/draw", "/api/v1/lottery/blind-box/open",
  ]);
  assert.deepEqual(omniaiRequests.map((row) => row.path), ["/api/v1/auth/refresh", "/api/checkin/status", "/api/checkin"]);
  assert.ok(omniaiRequests.every((row) => row.key === (row.path === "/api/v1/auth/refresh" ? undefined : "omniai-panel-access")
    && row.apiKey === undefined && row.cookie === undefined));
  assert.ok(presetRequests.every((row) => row.key === (row.path.endsWith("/auth/refresh") ? undefined : "preset-panel-jwt") && row.apiKey === undefined && row.cookie === undefined));
  assert.doesNotMatch(text, /checkin-private-key|private-checkin-body|private-checkin-error|preset-panel-jwt|preset-refresh-seed|preset-refresh-rotated|omniai-panel-access|omniai-refresh-seed|omniai-refresh-rotated|custom-panel-token|preset-inference-secret|omniai-inference-secret/);
  assert.equal(results.checkin_telegram.outcome, "failed");
  assert.match(results.checkin_telegram.message ?? "", /请在 Telegram Accounts 重新扫码登录/);
  assert.match(results.checkin_preset.message ?? "", /开盲盒 2 个/);
  for (const output of [text, logs]) {
    assert.ok(!output.includes(binding.apiHash) && !output.includes(pageToken) && !output.includes("telegram-inference-secret"), "Telegram secrets must stay out of checkin output, history and logs");
  }
  const before = presetRequests.length, beforeOmni = omniaiRequests.length;
  // Gateway restarts leave the service's rotated checkin credentials intact.
  await stopGateway();
  await startGateway();
  await checkTelegramPage(binding, pageToken);
  await run("checkin_preset", pageToken);
  await run("checkin_omniai", pageToken);
  assert.ok(presetRequests.length > before, "second manual checkin actually invoked preset again");
  assert.ok(omniaiRequests.length > beforeOmni, "second manual checkin actually invoked OmniAI preset again");
  assert.equal(presetRequests.filter((row) => row.path.endsWith("/auth/refresh")).length, 1, "new host reuses persisted Xingchi access token");
  assert.equal(omniaiRequests.filter((row) => row.path === "/api/v1/auth/refresh").length, 1, "new host reuses persisted OmniAI access token");
  await stopGateway();
  await restartService();
  const restartedToken = await checkTelegramPage(binding);
  assert.notEqual(restartedToken, pageToken, "service restart rotates the page token");
  await startGateway();
  const servicePresetStart = presetRequests.length, serviceOmniStart = omniaiRequests.length;
  await run("checkin_preset", restartedToken);
  await run("checkin_omniai", restartedToken);
  assert.ok(presetRequests.length > servicePresetStart && omniaiRequests.length > serviceOmniStart, "presets execute after an independent service restart");
  assert.equal(presetRequests.filter((row) => row.path.endsWith("/auth/refresh")).length, 1, "service restart reuses durable Xingchi credentials");
  assert.equal(omniaiRequests.filter((row) => row.path === "/api/v1/auth/refresh").length, 1, "service restart reuses durable OmniAI credentials");
  await assertPrivateHostState();
  console.log("PASS: page checkin through an independent Bun service: Xingchi and OmniAI presets, durable rotated tokens across host and service restarts, sign-in/draw/boxes, independent credentials, lazy custom code/modules, safe failures, unlogged Telegram binding, and service-owned page tokens.");
}

async function testScheduledCheckins(): Promise<void> {
  await stopGateway();
  const start = checkinRequests.length, firstMinute = Math.floor(Date.now() / 60000);
  const global = { models: { test: {} }, baseURL: `${billingURL}/v1`, balance: false, http1Only: true,
    checkinCron: "* * * * *", checkin: { type: "code", source: `
      const response = await ctx.fetch("/checkin", { method: "POST", headers: ctx.headers });
      return { outcome: response.ok ? "claimed" : "failed" };
    ` } };
  await setOptions({ global, providers: {
    scheduled_auto: { key: { key: "scheduled-auto-key", cred: "auto-panel" } },
    scheduled_pool: { key: { id: "pool", keys: ["scheduled-pool-key", "unused-pool-member"], cred: "pool-panel" } },
    scheduled_blank: { key: { key: "scheduled-blank-key", cred: " " } },
  } });
  // No gateway is running: saving activates service-owned scheduled tasks.
  for (let i = 0; i < 100 && checkinRequests.length < start + 2; i++) await delay(100);
  const attempts = checkinRequests.slice(start);
  assert.ok(attempts.some(({ key }) => key === "scheduled-auto-key"), "service schedules account checkin with the gateway closed");
  assert.ok(attempts.some(({ key }) => key === "scheduled-pool-key"), "pool checkin executes once with its outer credential");
  assert.ok(attempts.every(({ key, method }) => ["scheduled-auto-key", "scheduled-pool-key"].includes(key ?? "") && method === "POST"));
  for (const key of ["scheduled-auto-key", "scheduled-pool-key"]) {
    assert.ok(attempts.filter(row => row.key === key).length <= Math.floor(Date.now() / 60000) - firstMinute + 1,
      "at most one scheduled POST per account per calendar minute");
  }
  console.log("PASS: checkin + credential schedules accounts and outer pools in the independent service, without a gateway or legacy flag; blank credentials stay inactive.");
}

async function testLiveConfiguration(): Promise<void> {
  await stopGateway();
  const config = { baseURL: `${upstreamURL}/v1`, key: { id: "stable", key: "live-before", cred: "old-panel" },
    models: { test: {} }, balance: false, http1Only: true, maxMessages: 0 };
  await setOptions({ providers: { live_config: config } });
  await startGateway();
  assert.match(await request("responses", { model: "live_config/test", input: "before runtime save", stream: false }), /native reply/);
  assert.equal(upstreamCredentials.at(-1), "Bearer live-before");
  const token = await pageToken(), current = await configRequest("get", token, {});
  const replacement = { providers: { live_config: {
    ...config, key: { id: "stable", key: "live-after", cred: "new-panel" }, timeoutMs: 5000, diagnostics: true,
    headers: { "x-live-config": "applied" }, checkinCron: "0 0 31 2 *", checkin: { type: "code", source: 'return { outcome: "done" };' },
  } } };
  rememberSecrets(replacement);
  const saved = await configRequest("set", token, { revision: current.revision, options: replacement });
  assert.equal(saved.registrationChanged, false, "runtime-only changes preserve host registration");
  assert.match(await request("responses", { model: "live_config/test", input: "existing host after runtime save", stream: false }), /native reply/);
  assert.equal(upstreamCredentials.at(-1), "Bearer live-after", "existing host uses the replacement runtime credential");
  assert.equal(upstreamWire.at(-1)!.headers["x-live-config"], "applied");
  await stopGateway();
  console.log("PASS: an existing Magpie host continues inference after runtime-only page save using the new credentials and headers without plugin reload or 409.");
}

async function testBalances() {
  await stopGateway();
  const shared = { models: { test: { name: "Local balance model" } }, http1Only: true };
  await setOptions({ providers: {
    balance_a: { ...shared, baseURL: [`${billingURL}/v1`, `${billingURL}/backup/v1`], key: { keys: ["balance-key-a", "balance-fallback-key", " balance-key-a "] } },
    balance_b: { ...shared, baseURL: `${billingURL}/v1`, apiKey: "balance-key-b", balance: "openai" },
    balance_sub2api: { ...shared, baseURL: [`${billingURL}/proxy/v1`, `${billingURL}/backup/v1`], key: "balance-sub2api-key", balance: "sub2api", protocol: "anthropic" },
    balance_none: { ...shared, baseURL: `${billingURL}/v1`, key: "balance-none-key", balance: "none" },
    balance_root: { ...shared, baseURL: `${billingURL}/v1`, key: "balance-root-key", protocol: "anthropic" },
    balance_partial: { ...shared, baseURL: `${billingURL}/v1`, key: { keys: ["balance-partial-key", "balance-partial-error-key", "balance-partial-key"] } },
    balance_off: { ...shared, baseURL: `${billingURL}/v1`, key: "balance-disabled-key", balance: false },
    balance_error: { ...shared, baseURL: `${billingURL}/v1`, key: { keys: ["balance-error-key", "balance-error-key-2", "balance-error-key"] } },
  } });
  await startGateway();
  const installed: PluginListing = JSON.parse(await command(["plugin", "list", "--json"]));
  assert.deepEqual(installed.loaded.find((plugin) => plugin.spec === pluginDir)!.provides.sort(), [...expectedProviders].sort());
  // Inference fallback must not change the balance query's first base or pool.
  const routed = await request("responses", { model: "balance_a/test", input: "balance is independent of inference fallback", store: false, stream: false });
  assert.match(routed, /balance inference reply/);
  assert.deepEqual(balanceInference.at(-1), { path: "/backup/v1/responses", key: "balance-fallback-key" });
  const response = await fetch(`http://${addr}/v1/magpie/quotas`, { headers: { authorization: "Bearer magpie" }, signal: AbortSignal.timeout(30000) });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const quotas: QuotaCard[] = JSON.parse(text).data;
  const expected = new Map([["balance_a", 50.16], ["balance_b", 0], ["balance_root", 7.75], ["balance_sub2api", 18.75]]);
  assert.ok(Array.isArray(quotas));
  for (const card of quotas) {
    assert.ok(expectedProviders.includes(card.provider), "Quota cards must belong only to the isolated mock providers");
    if (card.provider === "balance_none" || card.provider === "balance_off") {
      assert.deepEqual(card.windows, []);
      assert.equal(card.error, undefined);
    }
  }
  for (const [provider, balance] of expected) {
    const card = quotas.find((entry) => entry.provider === provider);
    assert.ok(card, `Magpie must expose the native usage card for ${provider}`);
    assert.equal(card.error, undefined);
    const window = card.windows.find((entry) => entry.name === "余额");
    assert.equal(window?.balance, balance);
    assert.equal(window!.aside, true, "Balance is informational and must not block routing");
  }
  const partial = quotas.find((card) => card.provider === "balance_partial")!;
  assert.equal(partial?.error, "余额查询部分成功（1/2）", "Partial failures must expose only deduplicated success/total counts");
  assert.equal(partial.windows.length, 1, "Magpie must retain a partial balance window alongside its warning");
  assert.equal(partial.windows[0].name, "余额（部分）");
  assert.equal(partial.windows[0].balance, 7.5);
  assert.equal(partial.windows[0].aside, true);
  const failed = quotas.find((card) => card.provider === "balance_error");
  assert.ok(failed?.error, "Unsupported billing must produce a visible, redacted card error");
  assert.equal(failed.windows.length, 0);
  for (const key of ["balance-error-key", "balance-error-key-2", "balance-partial-error-key"]) {
    assert.ok(balanceRequests.some((row) => row.key === key), "Every distinct failed pool key must be queried");
    const initialSubscriptions = balanceRequests.filter((row) => row.key === key && row.path === "/v1/dashboard/billing/subscription");
    assert.equal(initialSubscriptions.length, 1, "Duplicate failed keys must not create duplicate account queries");
  }
  assert.ok(balanceRequests.some((row) => row.key === "balance-key-a"), "Magpie must invoke the provider's native auth.usage hook");
  assert.ok(balanceRequests.some((row) => row.key === "balance-fallback-key"), "Balance must include every distinct configured key, not only the inference winner");
  assert.ok(!balanceRequests.some((row) => row.key === "balance-disabled-key"), "balance:false must not issue billing requests");
  assert.ok(!balanceRequests.some((row) => row.key === "balance-none-key"), "balance:none must not issue usage requests");
  assert.deepEqual(balanceRequests.filter((row) => row.key === "balance-sub2api-key").map((row) => row.path), ["/proxy/v1/usage"], "Sub2API must query only usage under the first API base");
  assert.ok(balanceRequests.every((row) => row.method === "GET" && row.apiKey === undefined), "Billing always uses Bearer auth, including Anthropic providers");
  assert.ok(balanceRequests.every((row) => !row.path.startsWith("/backup/")), "Every pool key must use only the first configured billing base");
  for (const key of ["balance-key-a", "balance-key-b", "balance-fallback-key", "balance-partial-key"]) {
    assert.deepEqual(balanceRequests.filter((row) => row.key === key).map((row) => row.path).sort(), ["/v1/dashboard/billing/subscription", "/v1/dashboard/billing/usage"]);
  }
  assert.deepEqual(balanceRequests.filter((row) => row.key === "balance-root-key").map((row) => row.path).sort(), [
    "/dashboard/billing/subscription", "/dashboard/billing/usage", "/v1/dashboard/billing/subscription", "/v1/dashboard/billing/usage",
  ]);
  for (const row of balanceRequests.filter((entry) => entry.path.endsWith("/dashboard/billing/usage"))) {
    assert.equal(row.start, "1970-01-01");
    assert.match(row.end!, /^\d{4}-\d{2}-\d{2}$/);
  }
  for (const secret of [...balanceAccounts.keys(), "balance-disabled-key", "balance-sub2api-key", "balance-none-key", "balance-error-key", "balance-error-key-2", "balance-partial-error-key", balanceFailure]) {
    assert.ok(!text.includes(secret), "Quota output must not expose credentials or upstream error bodies");
    assert.ok(!logs.includes(secret), "Host logs must not expose credentials or upstream error bodies");
  }
  const zeroReply = await request("responses", { model: "balance_b/test", input: "zero balance is informational", store: false, stream: false });
  assert.match(zeroReply, /balance inference reply/);
  assert.deepEqual(balanceInference.at(-1), { path: "/v1/responses", key: "balance-key-b" });
  console.log("PASS: native auth.usage in real Magpie/Bun: OpenAI/Sub2API/none mode selection, deduplicated key-pool totals, partial balances with safe counts, all-failed errors, zero-balance inference, disabled balance, first-base isolation, root billing fallback, and redacted failures.");
  await stopGateway();
}

async function testFallback() {
  // Same-provider fallback runs inside the real Bun host, not Magpie's
  // cross-provider retries. Exhaust every URL for a key before moving that key.
  await stopGateway();
  const fallbackConfig = { balance: false, baseURL: fallbackURLs, key: { keys: ["local-fallback-key-1", "local-fallback-key-2"] },
    models: { test: { name: "Local fallback model" } }, http1Only: true };
  const initialPairs = ["a:local-fallback-key-1", "b:local-fallback-key-1", "a:local-fallback-key-2", "b:local-fallback-key-2"];
  const assertFallbackAttempts = (start: number, pairs: string[], method = "POST", path = "/v1/responses") => {
    assert.deepEqual(fallbackAttempts.slice(start), pairs.map((pair) => ({ pair, method, path })));
  };
  await setOptions({ providers: { fallback: fallbackConfig } });
  let fallbackStart = fallbackAttempts.length;
  await startGateway();
  assertFallbackAttempts(fallbackStart, []);
  const fallbackReply: ResponseBody = JSON.parse(await request("responses", { model: "fallback/test", input: "try every URL before rotating key", store: false, stream: false }));
  assert.equal(fallbackReply.output.flatMap((item) => item.content ?? []).map((part) => part.text ?? "").join(""), "fallback reply");
  assertFallbackAttempts(fallbackStart, initialPairs);
  fallbackStart = fallbackAttempts.length;
  const fallbackStream = await request("responses", { model: "fallback/test", input: "retain successful URL and key", store: false, stream: true });
  assert.match(fallbackStream, /fallback reply/); assert.match(fallbackStream, /response.completed/);
  assertFallbackAttempts(fallbackStart, [initialPairs[3]]);
  const fallbackAuth = await assertPrivateHostState();
  assert.ok(Object.values(fallbackAuth).some((account) => account.key?.startsWith("advanced-provider:fallback:")), "host credentials are account references independent of the selected upstream key");
  // Restarting Magpie must not reset the service's shared successful queue.
  await stopGateway();
  fallbackStart = fallbackAttempts.length;
  await startGateway();
  await request("responses", { model: "fallback/test", input: "fallback state survives host reload", store: false, stream: false });
  assertFallbackAttempts(fallbackStart, [initialPairs[3]]);
  // Only a standalone-service restart restores the volatile configured order.
  await stopGateway();
  await restartService();
  fallbackStart = fallbackAttempts.length;
  await startGateway();
  await request("responses", { model: "fallback/test", input: "fallback state resets on service restart", store: false, stream: false });
  assertFallbackAttempts(fallbackStart, initialPairs);
  // The retained pair can fail later: start with it, rotate its base first,
  // then exhaust the other key using the updated URL order.
  fallbackSuccess = initialPairs[0];
  fallbackStart = fallbackAttempts.length;
  await request("responses", { model: "fallback/test", input: "recover from a previously successful pair", store: false, stream: false });
  assertFallbackAttempts(fallbackStart, [initialPairs[3], initialPairs[2], initialPairs[1], initialPairs[0]]);
  fallbackStart = fallbackAttempts.length;
  await request("responses", { model: "fallback/test", input: "retain newly successful pair", store: false, stream: false });
  assertFallbackAttempts(fallbackStart, [initialPairs[0]]);

  // Omitted models exercises startup discovery with the apiKey alias. Its
  // winning pair must also be the first inference attempt in that same host.
  await stopGateway();
  fallbackSuccess = initialPairs[3];
  const { key: fallbackKeys, models: fallbackModels, ...discoveryConfig } = fallbackConfig;
  await setOptions({ providers: { fallback_discovery: { ...discoveryConfig, apiKey: fallbackKeys } } });
  // Registration in the options CLI already discovered this snapshot. Restart
  // only the service to observe a fresh discovery queue and catalog below.
  await restartService();
  fallbackStart = fallbackAttempts.length;
  await startGateway();
  // Startup discovery exhausts the candidates, then reads each key's list once.
  // Every later refresh starts with the winning pair and re-reads each key.
  const discovered = fallbackAttempts.slice(fallbackStart);
  const expectedAttempts = (pairs: string[]) => pairs.map((pair) => ({ pair, method: "GET", path: "/v1/models" }));
  const startup = [...initialPairs, ...initialPairs];
  assert.deepEqual(discovered.slice(0, startup.length), expectedAttempts(startup));
  const rest = discovered.slice(startup.length), perRefresh = [initialPairs[3], ...initialPairs];
  assert.equal(rest.length % perRefresh.length, 0, "model refresh must start with the winning pair and re-read every key");
  for (let i = 0; i < rest.length; i += perRefresh.length)
    assert.deepEqual(rest.slice(i, i + perRefresh.length), expectedAttempts(perRefresh));
  fallbackStart = fallbackAttempts.length;
  const discoveredReply = await request("responses", { model: "fallback_discovery/test", input: "discovery and inference share routing state", store: false, stream: false });
  assert.match(discoveredReply, /fallback reply/);
  // A background model refresh can overlap inference even after gateway readiness.
  const attempts = fallbackAttempts.slice(fallbackStart);
  assert.deepEqual(attempts.filter((a) => a.method !== "GET"), [{ pair: initialPairs[3], method: "POST", path: "/v1/responses" }]);
  for (const attempt of attempts.filter((a) => a.method === "GET")) {
    assert.equal(attempt.path, "/v1/models");
    assert.ok(initialPairs.includes(attempt.pair), "model refresh may only query configured pairs");
  }
  await stopGateway();

  // Explicit sessions keep their own successful key even when another session
  // changes the provider's shared fallback order. Short inputs avoid compaction.
  await setOptions({ providers: { fallback_sessions: {
    ...fallbackConfig, stateDir: join(sandbox, "fallback-session-state"),
  } } });
  fallbackSessionSuccess.set("affinity-A", new Set([initialPairs[0]]));
  fallbackSessionSuccess.set("affinity-B", new Set([initialPairs[3]]));
  await startGateway();
  const sessionAttempts = (session: string) => fallbackSessionAttempts.filter((entry) => entry.marker === `affinity-${session}`);
  const sessionRequest = async (session: string, stream = false, expectedStatus: ExpectedStatus = 200) => {
    const start = fallbackAttempts.length, detailStart = fallbackSessionAttempts.length;
    const clientId = `integration-session-${session}`;
    const reply = await request("responses", { model: "fallback_sessions/test", session_id: clientId,
      metadata: { session_id: clientId }, prompt_cache_key: clientId,
      input: `affinity-${session}`, store: false, stream }, { "x-codex-turn-state": "local-stale-turn" }, expectedStatus);
    if (expectedStatus === 200) {
      assert.match(reply, /fallback reply/);
      if (stream) assert.match(reply, /response.completed/);
    }
    const attempts = fallbackAttempts.slice(start), details = fallbackSessionAttempts.slice(detailStart);
    assert.ok(attempts.length > 0);
    assert.ok(attempts.every((entry) => entry.method === "POST" && entry.path === "/v1/responses"));
    assert.equal(details.length, attempts.length);
    for (const [index, entry] of details.entries()) {
      assert.ok(entry.sessionId);
      assert.equal(entry.cacheKey, entry.sessionId);
      assert.equal(entry.metadataSessionId, entry.sessionId);
      if (entry.sessionId !== clientId) {
        assert.equal(entry.headerSessionId, entry.sessionId);
        assert.equal(entry.headerSessionAlias, undefined);
        assert.equal(entry.turnState, undefined, "A new upstream session must drop the old turn's sticky state");
      }
      if (index > 0) {
        const prior = details[index - 1];
        if (prior.key === entry.key) assert.equal(entry.sessionId, prior.sessionId, "URL fallback on the same key must keep its session ID");
        else assert.notEqual(entry.sessionId, prior.sessionId, "Key fallback must use a fresh session ID before sending the attempt");
      }
    }
    return attempts.map((entry) => entry.pair.split(":")[1]);
  };
  assert.deepEqual(await sessionRequest("A"), ["local-fallback-key-1"]);
  const bInitial = await sessionRequest("B", true);
  assert.equal(bInitial[0], "local-fallback-key-1");
  assert.equal(bInitial.at(-1), "local-fallback-key-2");
  const bSessionId = sessionAttempts("B").at(-1)!.sessionId;
  assert.notEqual(bSessionId, "integration-session-B");
  const aBound = await sessionRequest("A");
  assert.ok(aBound.every((key) => key === "local-fallback-key-1"), "Session A must retain key 1 after B rotates to key 2");
  const bBound = await sessionRequest("B", true);
  assert.ok(bBound.every((key) => key === "local-fallback-key-2"), "Session B must retain key 2 after A uses key 1");
  assert.equal(sessionAttempts("B").at(-1)!.sessionId, bSessionId, "B keeps its new upstream session ID across requests");
  fallbackSessionSuccess.set("affinity-A", new Set([initialPairs[3]]));
  const aRecovered = await sessionRequest("A");
  assert.equal(aRecovered[0], "local-fallback-key-1", "A retries its bound key before rotating on failure");
  assert.equal(aRecovered.at(-1), "local-fallback-key-2");
  const aSessionId = sessionAttempts("A").at(-1)!.sessionId;
  assert.notEqual(aSessionId, "integration-session-A");
  assert.notEqual(aSessionId, bSessionId, "Independent sessions cannot share the generated upstream ID");
  assert.ok((await sessionRequest("A")).every((key) => key === "local-fallback-key-2"), "Successful recovery must update A's binding");
  assert.equal(sessionAttempts("A").at(-1)!.sessionId, aSessionId);
  fallbackSessionSuccess.set("affinity-A", new Set());
  await sessionRequest("A", false, [401, 403]);
  fallbackSessionSuccess.set("affinity-A", new Set([initialPairs[3]]));
  await sessionRequest("A");
  assert.equal(sessionAttempts("A").at(-1)!.sessionId, aSessionId, "All-failed retries must not overwrite the successful session ID");
  await stopGateway();
  // With every pair healthy, only the persisted binding can select key 2 after
  // the service's shared in-memory queue resets to configured key 1.
  for (const session of ["A", "B"]) fallbackSessionSuccess.set(`affinity-${session}`, new Set(initialPairs));
  await restartService();
  await startGateway();
  for (const session of ["A", "B"]) {
    assert.deepEqual(await sessionRequest(session), ["local-fallback-key-2"], `Session ${session}'s successful key must survive a real host restart`);
    assert.equal(sessionAttempts(session).at(-1)!.sessionId, session === "A" ? aSessionId : bSessionId,
      `Session ${session}'s generated upstream ID must survive a real host restart`);
  }
  // Provider retry: a pool key's whole URL group is retried after transient failures.
  await stopGateway();
  fallbackRetryFailures.set("retry-single", 2);
  fallbackSuccess = initialPairs[3];
  await setOptions({ providers: { fallback_retry: {
    ...fallbackConfig,
    key: { id: "retrypool", keys: ["local-fallback-key-2"] },
    retry: { initialDelayMs: 1, maxDelayMs: 1, pool: { sameKeyRetries: 1 } },
    stateDir: join(sandbox, "fallback-retry-state"),
  } } });
  await restartService();
  await startGateway();
  fallbackStart = fallbackAttempts.length;
  const retryReply = await request("responses", { model: "fallback_retry/test", input: "retry-single transient upstream failure", store: false, stream: false });
  assert.match(retryReply, /fallback reply/);
  assertFallbackAttempts(fallbackStart, [initialPairs[2], initialPairs[3], initialPairs[2], initialPairs[3]]);
  console.log("PASS: same-provider 2 URLs x 2 keys: URL-before-key attempts, JSON/SSE, recovery, queue persistence across host reload and reset on service restart, discovery routing, isolated session-key affinity, key-switch session ID rotation, all-failed rollback, durable restart persistence, and provider-level retry after transient failures.");
  await stopGateway();
}

try {
  await copyPlugin();
  // Magpie loads providers even with discovery disabled and does not apply
  // manifest.options as defaults. Seed its observed CLI-serialized record in
  // this sandbox before any command can load the copied plugin.
  const hostConfig = join(env.XDG_CONFIG_HOME, "magpie");
  await mkdir(hostConfig, { recursive: true });
  await writeFile(join(hostConfig, "plugins.json"), JSON.stringify({ plugins: [{ spec: pluginDir, options: { pagePort } }] }));
  // Even short-lived CLI commands load real plugin hosts. Bootstrap with an
  // independent service so their exit cannot race configuration preparation.
  await startService();
  await command(["plugin", "add", pluginDir]);
  await command(["plugin", "options", pluginDir, JSON.stringify({ pagePort })]);
  await command(["accounts", "discovery", "on"]);
  env.MAGPIE_NO_ACCOUNTS = "0";
  await waitService();
  const fresh: PluginListing = JSON.parse(await command(["plugin", "list", "--json"]));
  assert.deepEqual(fresh.loaded.find((p) => p.spec === pluginDir)!.provides ?? [], []);
  assert.deepEqual((await configRequest("get", await pageToken(), {})).options, { providers: {} });
  console.log("PASS: isolated bootstrap starts an explicit independent service before any plugin-host CLI load.");
  if (lifecycleOnly) {
    await testLifecycle();
  } else if (browserOnly) {
    await setOptions({ global: { baseURL: `${upstreamURL}/v1`, balance: false, http1Only: true, models: { test: {} },
      checkinCron: "0 0 31 2 *", checkin: { type: "code", source: 'return { outcome: "claimed", credit: 2.5, streak: 3, until: "2099-01-01", message: "Browser checkin complete" };' } },
      providers: { browser_qa: { name: "Browser QA", key: [
        { id: "account", name: "QA account", key: "browser-account-key", cred: "browser-account-cred" },
        { id: "pool", name: "QA pool", keys: ["browser-pool-one", "browser-pool-two"], cred: "browser-pool-cred" },
      ] } } });
    await startGateway();
    console.log(`BROWSER_QA: http://127.0.0.1:${webPort}/?key=isolated-browser-integration-key`);
    console.log(`DIRECT_EDITOR: ${serviceURL}/`);
    console.log(`GATEWAY_QA: http://${addr}/v1/responses`);
    console.log(`BROWSER_DONE: ${join(sandbox, "browser.done")}`);
    await new Promise<void>((resolveQA, rejectQA) => {
      const watcher = watch(sandbox, (_event, filename) => {
        if (filename !== "browser.done") return;
        clearTimeout(deadline); watcher.close(); resolveQA();
      });
      const deadline = setTimeout(() => { watcher.close(); rejectQA(new Error("browser QA handoff timed out")); }, 15 * 60_000);
      watcher.on("error", (error) => { clearTimeout(deadline); watcher.close(); rejectQA(error); });
    });
  } else {
  await command(["provider", "add", "Plain", "id=plain", `url=${upstreamURL}/v1`, "key=local-plain-key", "models=test", "list=off"]);
  const balanceOnly = process.argv.includes("--balance-only"), fallbackOnly = process.argv.includes("--fallback-only"), checkinOnly = process.argv.includes("--checkin-only");
  const imagesOnly = process.argv.includes("--images-only"), multiOnly = process.argv.includes("--multi-only"), sessionsOnly = process.argv.includes("--sessions-only");
  const all = !fallbackOnly && !balanceOnly && !checkinOnly && !imagesOnly && !multiOnly && !sessionsOnly;
  if (all || imagesOnly) await testImages();
  if (all || fallbackOnly) await testFallback();
  if (all || sessionsOnly) await testSessions();
  if (all || multiOnly) await testMultiProvider();
  if (all || balanceOnly) await testBalances();
  if (all || checkinOnly) {
    await testCheckins();
    await testScheduledCheckins();
    await testLiveConfiguration();
  }

  // Empty configuration removes registrations; retained historical accounts
  // must be references only, never upstream credentials.
  await stopGateway();
  await setOptions({ providers: {} });
  const connection = JSON.parse(await readFile(connectionPath, "utf8"));
  const manifest = await fetch(`${serviceURL}/internal/manifest`, { headers: { "X-Service-Token": connection.token }, signal: AbortSignal.timeout(5000) });
  assert.equal(manifest.status, 200);
  assert.ok((await manifest.json()).slots.every((slot: unknown) => slot === null), "empty private configuration exposes no live provider slots");
  const retainedCredentials = await assertPrivateHostState();
  for (const id of [all || fallbackOnly ? "fallback" : "", all || multiOnly ? "compact_a" : "", all || balanceOnly ? "balance_a" : "", all || checkinOnly ? "checkin_code" : ""].filter(Boolean)) {
    assert.ok(Object.values(retainedCredentials).some((a) => a.key?.startsWith(`advanced-provider:${id}:`)), `historical ${id} account retains only its reference`);
  }
  await startGateway();
  const remaining = await fetch(`http://${addr}/v1/models`, { headers: { authorization: "Bearer magpie" }, signal: AbortSignal.timeout(5000) });
  assert.equal(remaining.status, 200);
  const modelIds = (await remaining.json()).data.map((model: { id: string }) => model.id);
  assert.ok(modelIds.includes("plain/test"), "Unrelated configured providers remain available");
  // Magpie retains historical provides/models independently of live hooks.
  // Probe one historical model rather than mistaking that catalog for runtime.
  if (all || imagesOnly) {
    const count = upstreamWire.length;
    const removed = await fetch(`http://${addr}/v1/responses`, { method: "POST", headers: { authorization: "Bearer magpie", "content-type": "application/json" },
      body: JSON.stringify({ model: "mixed/normal", input: "removed provider must not execute", stream: false }), signal: AbortSignal.timeout(5000) });
    await removed.body?.cancel();
    assert.ok(removed.status >= 400 && removed.status < 500, "removed providers are unavailable through the historical host catalog");
    assert.equal(upstreamWire.length, count, "removed providers cannot make upstream calls");
  }
  assert.doesNotMatch(logs, /SyntaxError|ReferenceError/i);
  if (all) console.log("PASS: real Magpie Provider + Bun: Responses, Chat Completions and Anthropic Messages upstreams via providers-only configuration without login, isolated credentials, summary/pack, disabled native compression for message upstreams, trigger > compact > summary > optional pack, stable IDs on compaction, independent request-count rotation, no-threshold passthrough, exhausted-policy errors without host retries, tool calls, previous_response_id, conversations, JSON/SSE, and restart.");
  }
} catch (error) { console.error(logs); console.error(error); throw error; }
finally {
  try { await stopGateway(); }
  finally {
    try { await stopService(); }
    finally {
      for (const server of [upstream, ...fallbackUpstreams, billingUpstream]) {
        server.closeAllConnections();
        const closed = Promise.withResolvers<void>();
        server.close(() => closed.resolve());
        await closed.promise;
      }
      if (process.env.KEEP_INTEGRATION_SANDBOX) console.error("sandbox:", sandbox);
      // Windows can retain the exiting plugin host's directory handles briefly.
      else await rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}
