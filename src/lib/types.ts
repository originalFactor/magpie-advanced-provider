export type Protocol = "responses" | "chat" | "anthropic";

// Protocols and provider extensions carry arbitrary upstream JSON fields.
export type JsonObject = Record<string, any>;
export type FetchImpl = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
