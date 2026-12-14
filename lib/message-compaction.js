import { compactHistory } from "./session-compaction.js";
// Chat Completions and Messages never invoke either native Responses method.
export function compactMessages(body, protocol, policy, callbacks) {
    return compactHistory(body, protocol, policy, callbacks);
}
