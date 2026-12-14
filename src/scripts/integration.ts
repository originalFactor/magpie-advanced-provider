// Real Magpie Provider + Bun host. No user settings or
// real upstream accounts are accessed; all HTTP model calls stay on loopback.
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { once } from "node:events";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, readFile, readdir, mkdir, copyFile, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import type { JsonObject } from "../lib/types.js";
import type { ProviderConfig } from "../lib/provider-config.js";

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
  enablePack?: boolean;
  summary?: { provider: string; model: string; prompt: string };
}
type ExpectedStatus = number | number[];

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
let rejectTrigger = false, rejectCompact = false, rejectProviderSummary = false, rejectMessageSummary = false;
const compactionAttempts: ("trigger" | "compact" | "summary")[] = [];
const providerSummaries: { input: JsonObject[] }[] = [];
const messageRequests: MessageRequest[] = [], messageSummaries: MessageRequest[] = [];
const storedResponses = new Map<string, { reply: ResponseBody; history: JsonObject[] }>();
const storedConversations = new Map<string, JsonObject[]>([["conv_integration", []]]);
let responseNumber = 0;
const editBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0x80]);
const upstream = createServer(async (req, res) => {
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
    const isSummary = (req.url === "/v1/messages" ? body.system : body.messages?.[0]?.content)?.startsWith?.("Summarize the historical conversation");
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
  if (body.input?.[0]?.role === "system" && body.input[0].content?.startsWith("Summarize the historical conversation for continuation.")) {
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
    const reply = { id, object: "response", status: "completed", model: "test", previous_response_id: body.previous_response_id ?? null, conversation: conversation ? { id: conversation } : null,
      output: [{ type: "message", id: `msg_${responseNumber}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "native reply", annotations: [] }] }], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
    const history = [...base, ...input, ...reply.output]; storedResponses.set(id, { reply, history });
    if (conversation) storedConversations.set(conversation, history);
    if (body.stream) {
      res.setHeader("content-type", "text/event-stream");
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { ...reply, status: "in_progress", output: [] } })}\n\n`);
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: reply.output[0].id, output_index: 0, content_index: 0, delta: "native reply" })}\n\n`);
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
let fallbackSuccess = "b:local-fallback-key-2";
const fallbackUpstreams: Server[] = [];
for (const base of ["a", "b"]) {
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    // Favicon probes are not model requests and must not affect routing checks.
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
const portProbe = createServer(); portProbe.listen(0, "127.0.0.1"); await once(portProbe, "listening");
const addr = `127.0.0.1:${(portProbe.address() as AddressInfo).port}`; await new Promise((r) => portProbe.close(r));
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
  MAGPIE_ADDR: addr, MAGPIE_NO_ACCOUNTS: "1" };

let expectedProviders: string[] = [];
function command(args: string[], input = "", expectedCode = 0) {
  return new Promise<string>((resolveCommand, reject) => {
    const child = spawn(magpie, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.end(input);
    let out = "", errors = "";
    child.stdout.on("data", (b) => out += b);
    child.stderr.on("data", (b) => errors += b);
    const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(timer);
      // Plugin hosts may inherit a CLI pipe after the CLI itself exits. Keep
      // collecting output without letting those inherited handles pin Node.
      (child.stdout as Socket).unref?.(); (child.stderr as Socket).unref?.();
      if (code === expectedCode) {
        if (args[0] === "plugin" && args[1] === "options") expectedProviders = Object.entries<{ enabled?: boolean }>(JSON.parse(args[3]).providers ?? {})
          .filter(([, config]) => config.enabled !== false).map(([id]) => id);
        resolveCommand(out);
      } else reject(new Error(`magpie ${args.slice(0, 2).join(" ")} failed: ${errors}${out}`));
    });
  });
}

async function stopGateway() {
  if (!gateway) return;
  if (gateway.exitCode === null && gateway.signalCode === null) {
    gateway.kill("SIGTERM");
    const kill = setTimeout(() => gateway!.kill("SIGKILL"), 3000);
    await once(gateway, "exit"); clearTimeout(kill);
  }
  // As with short-lived CLI commands, a plugin may retain the gateway's pipes.
  (gateway.stdout as Socket).unref?.(); (gateway.stderr as Socket).unref?.();
}

async function startGateway() {
  gateway = spawn(magpie, ["serve"], { env, stdio: ["pipe", "pipe", "pipe"] });
  gateway.stdout.on("data", (b) => logs = (logs + b).slice(-32000)); gateway.stderr.on("data", (b) => logs = (logs + b).slice(-32000));
  let ready = false;
  for (let i = 0; i < 100; i++) {
    if (gateway.exitCode !== null) throw new Error(`gateway exited: ${logs}`);
    try {
      const res = await fetch(`http://${addr}/v1/models`, { headers: { authorization: "Bearer magpie" }, signal: AbortSignal.timeout(500) });
      // The built-in provider can be ready before the asynchronous plugin host.
      if (res.ok) {
        const models: { id: string }[] = (await res.json()).data ?? [];
        if (expectedProviders.every((id) => models.some((model) => model.id.startsWith(id + "/")))) { ready = true; break; }
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, logs);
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
  await command(["plugin", "options", resolve("."), JSON.stringify({ global: { balance: false }, providers: { session: {
    key: "local-session-key", baseURL: `${upstreamURL}/v1`, models: ["test"], stateDir: join(sandbox, "session-state"), http1Only: true,
    maxMessages: 4, enablePack: true, headers: { "session-id": "codex-integration-client", "thread-id": "codex-integration-client" }, ...overrides,
  }, ...(overrides.summary?.provider === "summary-helper" ? { "summary-helper": {
    protocol: "chat", baseURL: `${upstreamURL}/summary-api/v1`, key: "local-summary-key", models: { small: { id: "small-actual" } }, http1Only: true,
  } } : {}) } })]);
}

async function testSessions() {
  await configure();
  // The package registers only its Provider; no gateway request hooks or
  // JavaScript middleware should be loaded alongside it.
  const installed: PluginListing = JSON.parse(await command(["plugin", "list", "--json"]));
  assert.deepEqual(installed.loaded.find((p) => p.spec === resolve("."))!.provides, ["session"]);
  assert.equal(Object.keys(installed.middleware ?? {}).length, 0);
  await startGateway();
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
  // Rotation is controlled only by successful inference count, even when the
  // effective history is large enough that native compression would run.
  await configure({ maxMessages: 4, maxRequests: 2 }); await startGateway();
  const beforeCount = compactionAttempts.length;
  for (let i = 0; i < 4; i++) {
    await request("responses", { model: "session/test", input: fallbackInput(`rotation ${i}`), prompt_cache_key: "rotation-key", store: false, stream: i % 2 === 1 });
  }
  const rotated = upstreamSessions.slice(-4).map((row) => row.id);
  // Earlier tests already used the configured client ID, so changing to a
  // new prompt_cache_key provides a distinct session counter.
  assert.equal(rotated[0], "codex-integration-client"); assert.equal(rotated[1], rotated[0]);
  assert.notEqual(rotated[2], rotated[0]); assert.equal(rotated[3], rotated[2]);
  assert.ok(compactionAttempts.length > beforeCount);
  await stopGateway();
  await configure({ maxMessages: undefined, maxRequests: 1 }); await startGateway();
  const beforeRotationOnly = compactionAttempts.length;
  for (let i = 0; i < 2; i++) {
    await request("responses", { model: "session/test", input: fallbackInput(`rotation-only ${i}`), prompt_cache_key: "rotation-only-key", store: false, stream: i === 1 });
    assert.equal(upstreamRequests.at(-1)!.input.length, messages.length);
  }
  assert.equal(compactionAttempts.length, beforeRotationOnly);
  assert.notEqual(upstreamSessions.at(-1)!.id, upstreamSessions.at(-2)!.id);
  await stopGateway();
  const multi = { global: { balance: false }, providers: {
    compact_a: { name: "配置供应商 A", baseURL: `${upstreamURL}/v1`, key: "configured-key-a", models: ["test"], maxMessages: 6, enablePack: true, enableAlphaSearch: true, compactionNotice: true, diagnostics: true },
    compact_b: { name: "配置供应商 B", baseURL: `${upstreamURL}/v1`, apiKey: "configured-key-b", enablePack: false },
    chat_upstream: { protocol: "chat", baseURL: `${upstreamURL}/v1`, key: "configured-chat-key", models: ["chat-test"], maxMessages: 6, enablePack: false, compactionNotice: true },
    anthropic_upstream: { protocol: "anthropic", baseURL: `${upstreamURL}/v1`, key: "configured-anthropic-key", models: ["anthropic-test"], maxMessages: 6, enablePack: true, compactionNotice: true },
  } };
  await command(["plugin", "options", resolve("."), JSON.stringify(multi)]);
  const diagnosticsDir = join(sandbox, ".state", "magpie-autocompact", "compact_a");
  const diagnosticsPath = join(diagnosticsDir, "diagnostics.jsonl");
  await mkdir(diagnosticsDir, { recursive: true });
  await writeFile(diagnosticsPath, [1, 25].map((hours) => JSON.stringify({
    time: new Date(Date.now() - hours * 3600000).toISOString(), event: `seed_${hours}h`,
  })).join("\n") + "\n");
  // Provider capability metadata comes from the running plugin host.
  await startGateway();
  const multiple: PluginListing = JSON.parse(await command(["plugin", "list", "--json"]));
  assert.deepEqual(multiple.loaded.find((p) => p.spec === resolve("."))!.provides.sort(), ["anthropic_upstream", "chat_upstream", "compact_a", "compact_b"]);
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
  const diagnosticsText = await readFile(diagnosticsPath, "utf8");
  const diagnostics = diagnosticsText.trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(diagnostics.some((event) => event.event === "seed_1h"));
  assert.ok(!diagnostics.some((event) => event.event === "seed_25h"));
  assert.ok(diagnostics.some((event) => event.event === "planning" && event.compressionRequired));
  assert.ok(diagnostics.some((event) => event.event === "compaction_completed"));
  assert.doesNotMatch(diagnosticsText, /configured-key-a|native reply/);
  assert.equal(upstreamCredentials.at(-1), "Bearer configured-key-a");
  assert.ok(upstreamRequests.at(-1)!.input.length <= 6);
  await request("responses", { model: "compact_b/test", input: messages, stream: false });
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
  await command(["plugin", "options", resolve("."), JSON.stringify(multi)]);
  await startGateway();
  await request("responses", { model: "compact_a/test", input: "after key update", stream: false });
  assert.equal(upstreamCredentials.at(-1), "Bearer rotated-key-a");
  await request("responses", { model: "compact_b/test", input: "other key unchanged", stream: false });
  assert.equal(upstreamCredentials.at(-1), "Bearer configured-key-b");
}

async function testImages() {
  const mixed = { baseURL: `${upstreamURL}/v1`, key: "configured-key-a", balance: false, maxMessages: 6,
    models: { test: {}, canvas: { modalities: { output: ["image"] } } } };
  await command(["plugin", "options", resolve("."), JSON.stringify({ providers: { mixed } })]);
  await startGateway();
  const image = JSON.parse(await request("images/generations", { model: "mixed/canvas", prompt: "blue sky" }));
  assert.equal(image.data[0].b64_json, "aW1hZ2U=");
  const form = new FormData();
  form.set("model", "mixed/canvas");
  form.set("prompt", "add clouds");
  form.set("image", new Blob([editBytes], { type: "image/png" }), "sky.png");
  const edited = JSON.parse(await request("images/edits", form));
  assert.equal(edited.data[0].b64_json, "ZWRpdA==");
  assert.match(await request("responses", { model: "mixed/test", input: "hello", stream: false }), /native reply/);
  await stopGateway();
  console.log("PASS: Magpie Image through a mixed Responses provider.");
}

async function testCheckins() {
  await stopGateway();
  const source = `
    if (ctx.credential !== "custom-panel-token") throw new Error("missing custom credential");
    const response = await ctx.fetch("/checkin", { method: "POST", headers: ctx.headers });
    if (!response.ok) throw new Error("private-checkin-error");
    return { outcome: "claimed", credit: (await response.json()).credit, message: ctx.id + " signed in" };
  `;
  const shared = { models: { test: {} }, baseURL: `${billingURL}/v1`, balance: false, http1Only: true, icon: `${upstreamURL}/favicon.ico` };
  const providers = {
    checkin_code: { ...shared, key: { key: "checkin-code-key", cred: "custom-panel-token" }, checkin: { type: "code", source } },
    checkin_preset: { ...shared, key: { key: "preset-inference-secret", cred: "preset-refresh-seed" },
      headers: { cookie: "preset-inference-cookie" }, checkin: { type: "preset", preset: "xingchi" } },
    checkin_omniai: { ...shared, key: { key: "omniai-inference-secret", cred: "omniai-refresh-seed" },
      headers: { cookie: "omniai-inference-cookie" }, checkin: { type: "preset", preset: "omniai" } },
    checkin_module: { ...shared, key: { key: "checkin-module-key", cred: "module-panel-token" },
      checkin: { type: "module", source: "./test/fixtures/checkin.mjs" } },
    checkin_failed: { ...shared, key: { key: "checkin-private-key", cred: "failed-panel-token" },
      checkin: { type: "code", source: 'throw new Error("checkin-private-key private-checkin-body");' } },
    checkin_off: { ...shared, key: "checkin-off-key", checkin: false },
  } satisfies Record<string, ProviderConfig>;
  await command(["plugin", "options", resolve("."), JSON.stringify({ providers })]);
  assert.equal(checkinRequests.length + presetRequests.length + omniaiRequests.length, 0, "registration must not execute checkin code or presets");
  await startGateway();
  assert.equal(checkinRequests.length + presetRequests.length + omniaiRequests.length, 0, "checkin stays opt-in in the host");
  // The deliberately failing hook makes the CLI persist all outcomes and exit 1.
  const text = await command(["accounts", "checkin"], "", 1);
  assert.deepEqual(checkinRequests, [{ key: "checkin-code-key", method: "POST" }]);
  assert.match(text, /checkin_code/);
  assert.match(text, /checkin_module/);
  assert.match(text, /checkin_preset/);
  assert.match(text, /checkin_omniai/);
  assert.deepEqual(presetRequests.filter((row) => row.method === "POST").map((row) => row.path), [
    "/api/v1/auth/refresh", "/api/v1/user/checkin", "/api/v1/lottery/blind-box/open", "/api/v1/lottery/draw", "/api/v1/lottery/blind-box/open",
  ]);
  assert.deepEqual(omniaiRequests.map((row) => row.path), ["/api/v1/auth/refresh", "/api/checkin/status", "/api/checkin"]);
  assert.ok(omniaiRequests.every((row) => row.key === (row.path === "/api/v1/auth/refresh" ? undefined : "omniai-panel-access")
    && row.apiKey === undefined && row.cookie === undefined));
  assert.ok(presetRequests.every((row) => row.key === (row.path.endsWith("/auth/refresh") ? undefined : "preset-panel-jwt") && row.apiKey === undefined && row.cookie === undefined));
  assert.doesNotMatch(text, /checkin-private-key|private-checkin-body|private-checkin-error|preset-panel-jwt|preset-refresh-seed|preset-refresh-rotated|omniai-panel-access|omniai-refresh-seed|omniai-refresh-rotated|custom-panel-token|preset-inference-secret|omniai-inference-secret/);
  const state = await readFile(join(sandbox, ".config/magpie/plugin-checkin.json"), "utf8");
  assert.match(state, /claimed/);
  assert.match(state, /done/);
  assert.match(state, /failed/);
  assert.match(state, /checkin_preset/);
  assert.match(state, /开盲盒 2 个/);
  assert.doesNotMatch(state, /checkin-private-key|private-checkin-body|preset-panel-jwt|preset-refresh-seed|preset-refresh-rotated|omniai-panel-access|omniai-refresh-seed|omniai-refresh-rotated|custom-panel-token|preset-inference-secret|omniai-inference-secret/);
  const before = presetRequests.length, beforeOmni = omniaiRequests.length;
  // A new CLI process must load the durable rotated session, not spend the
  // original refresh seed again. Clear only this sandbox's host scheduling
  // record (already inspected above), leaving the plugin's auth cache intact.
  await stopGateway();
  await rm(join(sandbox, ".config/magpie/plugin-checkin.json"));
  await startGateway();
  await command(["accounts", "checkin"], "", 1);
  assert.ok(presetRequests.length > before, "second manual checkin actually invoked preset again");
  assert.ok(omniaiRequests.length > beforeOmni, "second manual checkin actually invoked OmniAI preset again");
  assert.equal(presetRequests.filter((row) => row.path.endsWith("/auth/refresh")).length, 1, "new host reuses persisted Xingchi access token");
  assert.equal(omniaiRequests.filter((row) => row.path === "/api/v1/auth/refresh").length, 1, "new host reuses persisted OmniAI access token");
  console.log("PASS: native auth.checkin in real Magpie/Bun: refresh-token Xingchi and OmniAI presets, durable rotated tokens across host processes, sign-in/draw/boxes, independent credentials, lazy custom code/modules, safe failures.");
}

async function testBalances() {
  await stopGateway();
  const shared = { models: { test: { name: "Local balance model" } }, http1Only: true, icon: `${upstreamURL}/favicon.ico` };
  await command(["plugin", "options", resolve("."), JSON.stringify({ providers: {
    balance_a: { ...shared, baseURL: [`${billingURL}/v1`, `${billingURL}/backup/v1`], key: { keys: ["balance-key-a", "balance-fallback-key", " balance-key-a "] } },
    balance_b: { ...shared, baseURL: `${billingURL}/v1`, apiKey: "balance-key-b", balance: "openai" },
    balance_sub2api: { ...shared, baseURL: [`${billingURL}/proxy/v1`, `${billingURL}/backup/v1`], key: "balance-sub2api-key", balance: "sub2api", protocol: "anthropic" },
    balance_none: { ...shared, baseURL: `${billingURL}/v1`, key: "balance-none-key", balance: "none" },
    balance_root: { ...shared, baseURL: `${billingURL}/v1`, key: "balance-root-key", protocol: "anthropic" },
    balance_partial: { ...shared, baseURL: `${billingURL}/v1`, key: { keys: ["balance-partial-key", "balance-partial-error-key", "balance-partial-key"] } },
    balance_off: { ...shared, baseURL: `${billingURL}/v1`, key: "balance-disabled-key", balance: false },
    balance_error: { ...shared, baseURL: `${billingURL}/v1`, key: { keys: ["balance-error-key", "balance-error-key-2", "balance-error-key"] } },
  } })]);
  const installed: PluginListing = JSON.parse(await command(["plugin", "list", "--json"]));
  assert.deepEqual(installed.loaded.find((plugin) => plugin.spec === resolve("."))!.provides.sort(), [...expectedProviders].sort());
  await startGateway();
  // Inference fallback must not change the balance query's first base or pool.
  const routed = await request("responses", { model: "balance_a/test", input: "balance is independent of inference fallback", store: false, stream: false });
  assert.match(routed, /balance inference reply/);
  assert.deepEqual(balanceInference.at(-1), { path: "/backup/v1/responses", key: "balance-fallback-key" });
  const response = await fetch(`http://${addr}/v1/magpie/quotas`, { headers: { authorization: "Bearer magpie" }, signal: AbortSignal.timeout(30000) });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const quotas: QuotaCard[] = JSON.parse(text).data;
  const expected = new Map([["balance_a", 50.16], ["balance_b", 0], ["balance_root", 7.75], ["balance_sub2api", 18.75]]);
  const allowed = new Set([...expected.keys(), "balance_partial", "balance_error"]);
  assert.ok(Array.isArray(quotas));
  assert.ok(quotas.every((card) => allowed.has(card.provider)), "Quota cards must belong only to the isolated mock providers");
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
    models: { test: { name: "Local fallback model" } }, http1Only: true, icon: `${upstreamURL}/favicon.ico` };
  const initialPairs = ["a:local-fallback-key-1", "b:local-fallback-key-1", "a:local-fallback-key-2", "b:local-fallback-key-2"];
  const assertFallbackAttempts = (start: number, pairs: string[], method = "POST", path = "/v1/responses") => {
    assert.deepEqual(fallbackAttempts.slice(start), pairs.map((pair) => ({ pair, method, path })));
  };
  await command(["plugin", "options", resolve("."), JSON.stringify({ providers: { fallback: fallbackConfig } })]);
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
  const fallbackAuth: Accounts = JSON.parse(await readFile(join(sandbox, ".config/magpie/plugin-auth.json"), "utf8"));
  assert.ok(Object.values(fallbackAuth).some((account) => account.key === "local-fallback-key-1"), "Host credentials remain the first configured key, independent of routing");
  assert.ok(!Object.values(fallbackAuth).some((account) => account.key === "local-fallback-key-2"), "Successful fallback keys must not replace host credentials");
  // A process restart must restore configuration order, not persist queue state.
  await stopGateway();
  fallbackStart = fallbackAttempts.length;
  await startGateway();
  await request("responses", { model: "fallback/test", input: "fallback state resets on host reload", store: false, stream: false });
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
  await command(["plugin", "options", resolve("."), JSON.stringify({ providers: { fallback_discovery: { ...discoveryConfig, apiKey: fallbackKeys } } })]);
  // The options CLI may launch its own plugin host; only observe the serving
  // process below, since each process deliberately starts with fresh queues.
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
  await command(["plugin", "options", resolve("."), JSON.stringify({ providers: { fallback_sessions: {
    ...fallbackConfig, stateDir: join(sandbox, "fallback-session-state"),
  } } })]);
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
        assert.equal(entry.headerSessionAlias, entry.sessionId);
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
  // the shared in-memory fallback queue resets to configured key 1.
  for (const session of ["A", "B"]) fallbackSessionSuccess.set(`affinity-${session}`, new Set(initialPairs));
  await startGateway();
  for (const session of ["A", "B"]) {
    assert.deepEqual(await sessionRequest(session), ["local-fallback-key-2"], `Session ${session}'s successful key must survive a real host restart`);
    assert.equal(sessionAttempts(session).at(-1)!.sessionId, session === "A" ? aSessionId : bSessionId,
      `Session ${session}'s generated upstream ID must survive a real host restart`);
  }
  console.log("PASS: same-provider 2 URLs x 2 keys: URL-before-key attempts, JSON/SSE, recovery, host reload reset, discovery routing, isolated session-key affinity, key-switch session ID rotation, all-failed rollback, and restart persistence.");
  await stopGateway();
}

try {
  // Magpie's discovery switch also suppresses configured plugin providers.
  // Enable it only after all home/config paths and child env are isolated.
  await command(["accounts", "discovery", "on"]);
  env.MAGPIE_NO_ACCOUNTS = "0";
  await command(["plugin", "add", resolve(".")]);
  const fresh: PluginListing = JSON.parse(await command(["plugin", "list", "--json"]));
  assert.deepEqual(fresh.loaded.find((p) => p.spec === resolve("."))!.provides ?? [], []);
  await command(["provider", "add", "Plain", "id=plain", `url=${upstreamURL}/v1`, "key=local-plain-key", "models=test", "list=off"]);
  const balanceOnly = process.argv.includes("--balance-only"), fallbackOnly = process.argv.includes("--fallback-only"), checkinOnly = process.argv.includes("--checkin-only");
  const imagesOnly = process.argv.includes("--images-only");
  const all = !fallbackOnly && !balanceOnly && !checkinOnly && !imagesOnly;
  if (all || imagesOnly) await testImages();
  if (all || fallbackOnly) await testFallback();
  if (all) await testSessions();
  if (all || balanceOnly) await testBalances();
  if (all || checkinOnly) await testCheckins();

  // Empty configuration removes all registrations without reviving the old
  // form/account metadata path. Previously saved credentials are retained.
  await stopGateway();
  await command(["plugin", "options", resolve("."), JSON.stringify({ providers: {} })]);
  const empty: PluginListing = JSON.parse(await command(["plugin", "list", "--json"]));
  assert.deepEqual(empty.loaded.find((p) => p.spec === resolve("."))!.provides ?? [], []);
  const retainedCredentials: Accounts = JSON.parse(await readFile(join(sandbox, ".config/magpie/plugin-auth.json"), "utf8"));
  if (all || fallbackOnly) assert.ok(Object.values(retainedCredentials).some((a) => a.key === "local-fallback-key-1"));
  if (all) assert.ok(Object.values(retainedCredentials).some((a) => a.key === "rotated-key-a"));
  if (all || balanceOnly) assert.ok(Object.values(retainedCredentials).some((a) => a.key === "balance-key-a"));
  if (all || checkinOnly) assert.ok(Object.values(retainedCredentials).some((a) => a.key === "checkin-code-key"));
  await startGateway();
  const remaining = await fetch(`http://${addr}/v1/models`, { headers: { authorization: "Bearer magpie" }, signal: AbortSignal.timeout(5000) });
  assert.equal(remaining.status, 200);
  const modelIds = (await remaining.json()).data.map((model: { id: string }) => model.id);
  assert.ok(modelIds.includes("plain/test"), "Unrelated configured providers remain available");
  // Magpie retains historical model listings independently of plugin hooks;
  // the empty `provides` above verifies this plugin no longer registers any.
  assert.doesNotMatch(logs, /SyntaxError|ReferenceError/i);
  if (all) console.log("PASS: real Magpie Provider + Bun: Responses, Chat Completions and Anthropic Messages upstreams via providers-only configuration without login, isolated credentials, summary/pack, disabled native compression for message upstreams, trigger > compact > summary > optional pack, stable IDs on compaction, independent request-count rotation, no-threshold passthrough, exhausted-policy errors without host retries, tool calls, previous_response_id, conversations, JSON/SSE, and restart.");
} catch (error) { console.error(logs); console.error(error); throw error; }
finally {
  await stopGateway();
  for (const server of [upstream, ...fallbackUpstreams, billingUpstream]) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  if (process.env.KEEP_INTEGRATION_SANDBOX) console.error("sandbox:", sandbox);
  // Windows can retain the exiting plugin host's directory handles briefly.
  else await rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
