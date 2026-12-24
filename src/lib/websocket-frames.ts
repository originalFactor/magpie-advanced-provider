// Minimal RFC 6455 text frames and a transport-neutral socket contract shared by
// the upstream Responses WebSocket client and the local service bridge.
import { createHash, randomBytes } from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export interface WebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: unknown) => void): void;
  removeEventListener(type: "open" | "message" | "close" | "error", listener: (event: unknown) => void): void;
}

export function acceptKey(key: string): string {
  return createHash("sha1").update(key + GUID).digest("base64");
}

function frame(opcode: number, payload: Buffer, mask: boolean): Uint8Array {
  const length = payload.length;
  const header = length < 126 ? 2 : length < 65536 ? 4 : 10;
  const maskBytes = mask ? 4 : 0;
  const out = Buffer.alloc(header + maskBytes + length);
  out[0] = 0x80 | opcode;
  if (length < 126) out[1] = length;
  else if (length < 65536) { out[1] = 126; out[2] = length >> 8; out[3] = length & 0xff; }
  else {
    out[1] = 127;
    const high = Math.floor(length / 2 ** 32), low = length >>> 0;
    out[2] = high >>> 24; out[3] = (high >>> 16) & 0xff; out[4] = (high >>> 8) & 0xff; out[5] = high & 0xff;
    out[6] = low >>> 24; out[7] = (low >>> 16) & 0xff; out[8] = (low >>> 8) & 0xff; out[9] = low & 0xff;
  }
  if (mask) {
    out[1] |= 0x80;
    const key = randomBytes(4);
    out.set(key, header);
    for (let i = 0; i < length; i++) out[header + 4 + i] = payload[i] ^ key[i % 4];
  } else payload.copy(out, header);
  return out;
}

export function encodeFrame(text: string, mask: boolean): Uint8Array {
  return frame(0x1, Buffer.from(text, "utf8"), mask);
}

export function closeFrame(code: number, reason = "", mask: boolean): Uint8Array {
  const body = Buffer.alloc(2 + Buffer.byteLength(reason));
  body.writeUInt16BE(code, 0);
  body.write(reason, 2);
  return frame(0x8, body, mask);
}

// A pong echoes the ping payload. Client->server frames must be masked
// (RFC 6455 5.3); server->client frames must not be.
export function pongFrame(payload: Uint8Array, mask: boolean): Uint8Array {
  return frame(0xa, Buffer.from(payload), mask);
}

export interface DecodedFrame {
  opcode: number;
  text: string;
  payload: Buffer;
  masked: boolean;
  code?: number;
}

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

interface BufferedChunk {
  data: Buffer;
  offset: number;
}

// Incremental frame decoder. Unconsumed bytes and an unfinished fragmented
// message survive across `push` calls, so frames and fragments may span any
// number of TCP chunks. Text/binary messages are returned once complete;
// control frames (close/ping/pong) are returned immediately. Incoming chunks
// are kept as a queue instead of concatenating the remaining buffer on every
// chunk, so a large frame does not cause quadratic copying.
export function createFrameDecoder() {
  const chunks: BufferedChunk[] = [];
  let buffered = 0;
  let fragmentOpcode: number | undefined;
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;

  const append = (chunk: Uint8Array) => {
    if (!chunk.byteLength) return;
    const data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    chunks.push({ data, offset: 0 });
    buffered += data.byteLength;
  };
  const ensure = (length: number) => {
    if (buffered < length) throw new Error("WebSocket frame is incomplete");
  };
  const byteAt = (index: number): number => {
    let remaining = index;
    for (const entry of chunks) {
      const available = entry.data.byteLength - entry.offset;
      if (remaining < available) return entry.data[entry.offset + remaining]!;
      remaining -= available;
    }
    throw new Error("WebSocket frame is incomplete");
  };
  const read = (length: number, copy = false): Buffer => {
    ensure(length);
    if (length === 0) return Buffer.alloc(0);
    const first = chunks[0]!;
    const available = first.data.byteLength - first.offset;
    if (available >= length) {
      const slice = first.data.subarray(first.offset, first.offset + length);
      const result = copy ? Buffer.from(slice) : slice;
      first.offset += length;
      buffered -= length;
      if (first.offset === first.data.byteLength) chunks.shift();
      return result;
    }
    const result = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length) {
      const entry = chunks[0]!;
      const take = Math.min(length - written, entry.data.byteLength - entry.offset);
      entry.data.copy(result, written, entry.offset, entry.offset + take);
      written += take;
      entry.offset += take;
      buffered -= take;
      if (entry.offset === entry.data.byteLength) chunks.shift();
    }
    return result;
  };
  const readHeader = (): { fin: boolean; opcode: number; masked: boolean; length: number; headerLength: number } | null => {
    if (buffered < 2) return null;
    const first = byteAt(0), second = byteAt(1);
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let headerLength = 2;
    if (length === 126) {
      if (buffered < 4) return null;
      length = (byteAt(2) << 8) | byteAt(3);
      headerLength = 4;
    } else if (length === 127) {
      if (buffered < 10) return null;
      const high = ((byteAt(2) << 24) | (byteAt(3) << 16) | (byteAt(4) << 8) | byteAt(5)) >>> 0;
      const low = ((byteAt(6) << 24) | (byteAt(7) << 16) | (byteAt(8) << 8) | byteAt(9)) >>> 0;
      length = high * 2 ** 32 + low;
      headerLength = 10;
    }
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_FRAME_BYTES) {
      throw new Error("WebSocket frame exceeds the size limit");
    }
    if (opcode >= 0x8) {
      if (!fin || length > 125) throw new Error("Invalid WebSocket control frame");
    } else if (opcode === 0x0) {
      if (fragmentOpcode === undefined) throw new Error("Unexpected WebSocket continuation frame");
    } else if (opcode === 0x1 || opcode === 0x2) {
      if (fragmentOpcode !== undefined) throw new Error("New WebSocket message started during fragmentation");
    } else {
      throw new Error("Unsupported WebSocket opcode");
    }
    return { fin, opcode, masked, length, headerLength };
  };

  return {
    push(chunk: Uint8Array): DecodedFrame[] {
      append(chunk);
      const frames: DecodedFrame[] = [];
      for (;;) {
        const header = readHeader();
        if (!header) break;
        const maskBytes = header.masked ? 4 : 0;
        if (buffered < header.headerLength + maskBytes + header.length) break;
        read(header.headerLength);
        const mask = header.masked ? read(4) : undefined;
        const payload = read(header.length, true);
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]!;
        const { opcode, masked } = header;
        if (opcode >= 0x8) {
          const close = opcode === 0x8 && payload.length >= 2;
          frames.push({ opcode, payload, masked, text: (close ? payload.subarray(2) : payload).toString("utf8"),
            ...(close ? { code: payload.readUInt16BE(0) } : {}) });
        } else if (opcode === 0x1 || opcode === 0x2) {
          if (payload.length > MAX_MESSAGE_BYTES) throw new Error("WebSocket message exceeds the size limit");
          if (header.fin) frames.push({ opcode, payload, masked, text: payload.toString("utf8") });
          else { fragmentOpcode = opcode; fragments = [payload]; fragmentBytes = payload.length; }
        } else if (opcode === 0x0 && fragmentOpcode !== undefined) {
          if (fragmentBytes + payload.length > MAX_MESSAGE_BYTES) throw new Error("WebSocket message exceeds the size limit");
          fragments.push(payload);
          fragmentBytes += payload.length;
          if (header.fin) {
            const message = Buffer.concat(fragments);
            frames.push({ opcode: fragmentOpcode, payload: message, masked, text: message.toString("utf8") });
            fragmentOpcode = undefined;
            fragments = [];
            fragmentBytes = 0;
          }
        }
      }
      return frames;
    },
  };
}
