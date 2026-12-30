import { gcm } from "@noble/ciphers/aes.js";
import { pbkdf2Async } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";

const FORMAT = "magpie-autocompact-transfer";
const VERSION = 1;
const ITERATIONS = 210_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface EncryptedTransfer {
  format: typeof FORMAT;
  version: typeof VERSION;
  encryption: "AES-256-GCM";
  kdf: "PBKDF2-SHA-256";
  iterations: number;
  salt: string;
  iv: string;
  ciphertext: string;
}

function browserBytes(value: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Array.from(value));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return browserBytes(bytes);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function encryptedTransfer(value: unknown): value is EncryptedTransfer {
  return record(value)?.format === FORMAT;
}

async function transformTransfer(
  operation: "encrypt" | "decrypt", password: string, salt: Uint8Array<ArrayBuffer>,
  iv: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array> {
  const { subtle } = crypto;
  const secret = encoder.encode(password);
  // 部分嵌入页面只提供 getRandomValues，仍使用相同的备份格式。
  if (!subtle) {
    const key = await pbkdf2Async(sha256, secret, salt, { c: ITERATIONS, dkLen: 32 });
    try {
      return gcm(key, iv)[operation](data);
    } finally {
      key.fill(0);
    }
  }
  const material = await subtle.importKey("raw", secret, "PBKDF2", false, ["deriveKey"]);
  const key = await subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: ITERATIONS, hash: "SHA-256" }, material,
    { name: "AES-GCM", length: 256 }, false, [operation],
  );
  return new Uint8Array(await subtle[operation]({ name: "AES-GCM", iv }, key, data));
}

export function isEncryptedTransfer(value: unknown): value is EncryptedTransfer {
  return encryptedTransfer(value);
}

export async function encryptTransfer(text: string, password: string): Promise<string> {
  if (!password) throw new Error("请输入加密密码");
  const salt = browserBytes(crypto.getRandomValues(new Uint8Array(16)));
  const iv = browserBytes(crypto.getRandomValues(new Uint8Array(12)));
  const ciphertext = await transformTransfer("encrypt", password, salt, iv, encoder.encode(text));
  return JSON.stringify({
    format: FORMAT, version: VERSION, encryption: "AES-256-GCM", kdf: "PBKDF2-SHA-256",
    iterations: ITERATIONS, salt: bytesToBase64(salt), iv: bytesToBase64(iv), ciphertext: bytesToBase64(ciphertext),
  } satisfies EncryptedTransfer);
}

export async function decryptTransfer(text: string, password: string): Promise<string> {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("请输入有效的 JSON"); }
  if (!encryptedTransfer(value)) return text;
  if (value.version !== VERSION || value.encryption !== "AES-256-GCM" || value.kdf !== "PBKDF2-SHA-256"
    || value.iterations !== ITERATIONS || typeof value.salt !== "string" || typeof value.iv !== "string" || typeof value.ciphertext !== "string") {
    throw new Error("不支持的加密格式");
  }
  if (!password) throw new Error("请输入解密密码");
  try {
    const plain = await transformTransfer("decrypt", password, base64ToBytes(value.salt),
      base64ToBytes(value.iv), base64ToBytes(value.ciphertext));
    return decoder.decode(plain);
  } catch { throw new Error("解密失败，请检查密码或备份内容"); }
}
