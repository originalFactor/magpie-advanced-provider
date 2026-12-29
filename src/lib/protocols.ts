import type { Protocol } from "./types.ts";

export const PROTOCOLS: Record<Protocol, { path: string; npm: string }> = {
  responses: { path: "responses", npm: "@ai-sdk/openai" },
  chat: { path: "chat/completions", npm: "@ai-sdk/openai-compatible" },
  anthropic: { path: "messages", npm: "@ai-sdk/anthropic" },
};

export const protocolPriority: Protocol[] = ["responses", "anthropic", "chat"];

export function selectProtocol(protocols: readonly Protocol[], inbound: Protocol): Protocol {
  // Account protocols are normalized in priority order at the config boundary.
  return protocols.includes(inbound) ? inbound : protocols[0];
}

export function inferenceProtocol(path: string): Protocol | undefined {
  return protocolPriority.find((protocol) => PROTOCOLS[protocol].path === path);
}
