import type { TransportFetch } from "./session-request.ts";

interface CodexTlsOptions {
  useCodexTls?: boolean;
  http1Only?: boolean;
  rejectUnauthorized?: boolean;
}

// Each owner closes its own pool; retiring one provider leaves other pools open.
export function createCodexFetch(options: CodexTlsOptions, fetchImpl: TransportFetch = fetch) {
  const open = async () => {
    const codex = await import("codexrequest-node");
    const dispatcher = codex.createDispatcher({
      profile: options.http1Only ? "http1" : "https",
      tls: { rejectUnauthorized: options.rejectUnauthorized !== false },
    });
    return { send: codex.fetch, dispatcher };
  };
  let client: ReturnType<typeof open> | undefined;
  const send: TransportFetch = options.useCodexTls ? async (input, init) => {
    const connection = await (client ??= open());
    const response = await connection.send(input, { ...init, dispatcher: connection.dispatcher });
    // Bun receives Undici objects. Expose native Responses to the host and runtime.
    const native = new Response(response.body, {
      status: response.status, statusText: response.statusText, headers: [...response.headers],
    });
    Object.defineProperties(native, {
      url: { value: response.url }, redirected: { value: response.redirected }, type: { value: response.type },
    });
    return native;
  } : fetchImpl;
  return {
    fetch: send,
    async close() { await client?.then(connection => connection.dispatcher.close(), () => {}); },
  };
}
