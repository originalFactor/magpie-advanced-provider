import { sessionHeaderNames } from "./session-identity.ts";
import type { JsonObject, Protocol } from "./types.ts";

function policyObject(value: unknown, path: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} 必须是对象`);
  return value as JsonObject;
}

export interface FieldPolicy {
  mode: "whitelist" | "blacklist" | "permissive";
  fields: ReadonlySet<string>;
}

export interface GatewayPolicy {
  stripSubagent?: boolean;
  useCodexHeaders?: boolean;
  headers: FieldPolicy;
  body: FieldPolicy;
}

function parsePolicy(value: unknown, kind: "headers" | "body"): FieldPolicy {
  const path = `gateway.${kind}`;
  const source = value === undefined ? {} : policyObject(value, path);
  for (const key of Object.keys(source)) {
    if (key !== "mode" && key !== "fields") throw new Error(`${path}.${key} 不是支持的配置字段`);
  }
  const mode = source.mode === undefined ? "whitelist" : source.mode;
  if (mode !== "whitelist" && mode !== "blacklist" && mode !== "permissive") {
    throw new Error(`${path}.mode 必须是 whitelist、blacklist 或 permissive`);
  }
  const fields = source.fields === undefined ? [] : source.fields;
  if (!Array.isArray(fields)) throw new Error(`${path}.fields 必须是字符串数组`);
  return { mode, fields: new Set(fields.map((field) => {
    if (typeof field !== "string" || !field.trim()) throw new Error(`${path}.fields 必须包含非空字符串`);
    const name = field.trim();
    return kind === "headers" ? name.toLowerCase() : name;
  })) };
}

export function parseGateway(value: unknown): GatewayPolicy {
  const source = value === undefined ? {} : policyObject(value, "gateway");
  for (const key of Object.keys(source)) {
    if (key !== "headers" && key !== "body") throw new Error(`gateway.${key} 不是支持的配置字段`);
  }
  return { headers: parsePolicy(source.headers, "headers"), body: parsePolicy(source.body, "body") };
}


// Fields consumed by the message, generation and public history codecs.
const core = ["model", "tools", "tool_choice", "temperature", "top_p", "stream"];
const consumed = {
  chat: new Set([...core, "messages", "max_tokens", "max_completion_tokens", "stop", "n"]),
  responses: new Set([...core, "input", "instructions", "max_output_tokens", "previous_response_id", "conversation"]),
  anthropic: new Set([...core, "messages", "system", "max_tokens", "stop_sequences"]),
};

const openAI = ["metadata", "user", "safety_identifier", "prompt_cache_key", "prompt_cache_retention", "prompt_cache_options",
  "store", "service_tier", "parallel_tool_calls", "top_logprobs", "moderation"];
const native = {
  chat: new Set([...openAI, "stream_options", "response_format", "reasoning_effort", "verbosity", "logprobs",
    "presence_penalty", "frequency_penalty", "seed", "logit_bias", "modalities", "web_search_options", "audio",
    "prediction", "functions", "function_call"]),
  responses: new Set([...openAI, "stream_options", "reasoning", "text", "include", "background", "background_options",
    "truncation", "max_tool_calls", "prompt", "context_management", "context_compression", "image", "storage_routing",
    "access_programs", "client_metadata", "generate"]),
  anthropic: new Set(["thinking", "top_k", "metadata", "service_tier", "output_config", "speed", "cache_control",
    "container", "diagnostics", "inference_geo", "context_management", "mcp_servers", "output_format"]),
};

const anthropicHeaders = new Set(["anthropic-version", "anthropic-beta", "anthropic-workspace-id", "anthropic-user-profile-id"]);
const openAIHeaders = new Set(["openai-beta", "openai-organization", "openai-project", "x-client-request-id",
  "originator", "x-codex-beta-features", "x-codex-exclude", "x-codex-exclude-stream-fields", "x-codex-turn-metadata",
  "x-codex-window-id", "x-codex-installation-id", "x-codex-turn-state"]);
const managed = new Set(["accept", "content-type", "content-length", "content-encoding", "host", "connection", "keep-alive",
  "transfer-encoding", "upgrade", "te", "trailer", "expect", "proxy-connection", "proxy-authorization", "proxy-authenticate",
  "authorization", "cookie", "x-api-key", "api-key", "x-advanced-provider-model", "x-service-token", "x-service-registration"]);

function pass(policy: FieldPolicy | undefined, key: string, same: boolean) {
  if (!policy) return false;
  return policy.mode === "permissive" || (same && policy.fields.has(key) === (policy.mode === "whitelist"));
}

export function inboundFields(source: Protocol, body: JsonObject, headers?: Headers) {
  const options: JsonObject = {};
  const extensions: [string, unknown][] = [];
  for (const [key, value] of Object.entries(body)) {
    if (consumed[source].has(key)) continue;
    if (native[source].has(key)) options[key] = value;
    else extensions.push([key, value]);
  }
  const connection = headers?.get("connection")?.toLowerCase().split(",").map((name) => name.trim());
  const entries: [string, string][] = [];
  headers?.forEach((value, name) => {
    if (!managed.has(name) && !connection?.includes(name)) entries.push([name, value]);
  });
  const generation = inboundGeneration(source, options);
  return { source, options, generation, extensions, headers: entries };
}

type Fields = ReturnType<typeof inboundFields> & { responseFields?: JsonObject };

export function outboundHeaders(ir: Fields & { stream: boolean }, target: Protocol, policy: FieldPolicy) {
  const headers = new Headers({ "content-type": "application/json", accept: ir.stream ? "text/event-stream" : "application/json" });
  for (const [name, value] of ir.headers) {
    if (name === "x-openai-actor-authorization" || name === "x-oai-attestation") {
      if (target === "responses" && ir.source === target) headers.set(name, value);
    } else if (anthropicHeaders.has(name)) {
      if (ir.source === "anthropic" && target === "anthropic") headers.set(name, value);
    } else if (openAIHeaders.has(name)) {
      if (ir.source !== "anthropic" && target !== "anthropic") headers.set(name, value);
    } else if (name === "user-agent" || sessionHeaderNames.has(name) || pass(policy, name, ir.source === target)) headers.set(name, value);
  }
  if (target === "anthropic" && !headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
  return headers;
}

function record(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Use a flat format description in the IR. Keep the schema itself untouched.
function inboundGeneration(source: Protocol, options: JsonObject) {
  if (source === "anthropic") {
    return {
      effort: options.output_config?.effort,
      format: options.output_config?.format ?? options.output_format,
      user: options.metadata?.user_id,
    };
  }
  if (source === "responses") {
    return {
      effort: options.reasoning?.effort,
      format: options.text?.format,
      verbosity: options.text?.verbosity,
      user: options.safety_identifier ?? options.user,
      logprobs: Array.isArray(options.include) && options.include.includes("message.output_text.logprobs"),
    };
  }
  const format = options.response_format;
  return {
    effort: options.reasoning_effort,
    format: format?.type === "json_schema" ? { ...format.json_schema, type: "json_schema" } : format,
    verbosity: options.verbosity,
    user: options.safety_identifier ?? options.user,
    logprobs: options.logprobs,
  };
}

export function outboundFields(ir: Fields, target: Protocol, policy?: FieldPolicy): JsonObject {
  const same = ir.source === target;
  const result = Object.fromEntries(ir.extensions.filter(([key]) =>
    !consumed[target].has(key) && !native[target].has(key) && pass(policy, key, same)));
  if (same) return { ...result, ...ir.options };

  const { effort, format, user, verbosity, logprobs } = ir.generation;
  if (ir.options.service_tier === "auto") result.service_tier = "auto";
  if (target === "anthropic") {
    if (user) result.metadata = { user_id: user };
    const output: JsonObject = {};
    if (["low", "medium", "high", "xhigh", "max"].includes(effort)) output.effort = effort;
    if (format?.type === "json_schema") output.format = { type: "json_schema", schema: format.schema };
    if (Object.keys(output).length) result.output_config = output;
    return result;
  }

  if (ir.source === "anthropic") {
    if (user) result.safety_identifier = user;
  } else {
    for (const key of openAI) if (Object.hasOwn(ir.options, key)) result[key] = ir.options[key];
  }
  const namedFormat = format?.type === "json_schema" && !format.name ? { ...format, name: "output" } : format;
  if (target === "responses") {
    if (effort != null) result.reasoning = { effort };
    const text: JsonObject = {};
    if (verbosity !== undefined) text.verbosity = verbosity;
    if (record(namedFormat)) text.format = namedFormat;
    if (Object.keys(text).length) result.text = text;
    if (logprobs === true) result.include = ["message.output_text.logprobs"];
    Object.assign(result, ir.responseFields);
  } else {
    if (effort != null) result.reasoning_effort = effort;
    if (verbosity !== undefined) result.verbosity = verbosity;
    if (record(namedFormat)) {
      const { type, ...schema } = namedFormat;
      result.response_format = type === "json_schema" ? { type, json_schema: schema } : namedFormat;
    }
    if (logprobs === true) result.logprobs = true;
  }
  return result;
}
