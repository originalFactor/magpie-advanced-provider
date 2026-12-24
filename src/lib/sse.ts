export const SSE_EVENT_LIMIT = 16 * 1024 * 1024;

export interface SseFrame {
  block: string;
  boundary: string;
  raw: string;
}

export interface SseParser {
  push(chunk: Uint8Array): SseFrame[];
  flush(): SseFrame[];
}

const BOUNDARY_END = /(?:\r?\n){2}$/;

// Incremental SSE framing. Decoded text is consumed line by line, so events
// spanning arbitrary chunk boundaries are joined once and never rescanned.
export function createSseParser(limit = SSE_EVENT_LIMIT): SseParser {
  const decoder = new TextDecoder();
  let parts: string[] = [];
  let size = 0;
  let lineEmpty = true;
  let finished = false;

  const append = (segment: string) => {
    if (!segment) return;
    size += segment.length;
    if (size > limit + 4) throw new Error("SSE event too large");
    const last = parts[parts.length - 1];
    if (last !== undefined && last.length + segment.length <= 4096) parts[parts.length - 1] = last + segment;
    else parts.push(segment);
  };
  const take = (): SseFrame => {
    const raw = parts.join("");
    const match = BOUNDARY_END.exec(raw);
    const boundary = match ? match[0] : "";
    parts = [];
    size = 0;
    lineEmpty = true;
    return { block: raw.slice(0, raw.length - boundary.length), boundary, raw };
  };
  const consume = (text: string, frames: SseFrame[]) => {
    let index = 0;
    while (index < text.length) {
      const newline = text.indexOf("\n", index);
      const end = newline < 0 ? text.length : newline + 1;
      const segment = text.slice(index, end);
      const hasNewline = newline >= 0;
      const content = hasNewline ? segment.slice(0, -1) : segment;
      append(segment);
      if (lineEmpty && (content === "" || content === "\r")) {
        if (hasNewline) frames.push(take());
      } else {
        lineEmpty = hasNewline;
      }
      index = end;
    }
  };

  return {
    push(chunk) {
      if (finished) throw new Error("SSE parser is closed");
      const frames: SseFrame[] = [];
      consume(decoder.decode(chunk, { stream: true }), frames);
      return frames;
    },
    flush() {
      if (finished) return [];
      finished = true;
      const frames: SseFrame[] = [];
      consume(decoder.decode(), frames);
      if (size > 0) frames.push(take());
      return frames;
    },
  };
}
