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

async function keyFor(password: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveKey"]);
  salt = browserBytes(salt);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: ITERATIONS, hash: "SHA-256" }, material,
    { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}

export function isEncryptedTransfer(value: unknown): value is EncryptedTransfer {
  return encryptedTransfer(value);
}

export async function encryptTransfer(text: string, password: string): Promise<string> {
  if (!password) throw new Error("请输入加密密码");
  const salt = browserBytes(crypto.getRandomValues(new Uint8Array(16)));
  const iv = browserBytes(crypto.getRandomValues(new Uint8Array(12)));
  const key = await keyFor(password, salt);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(text));
  return JSON.stringify({
    format: FORMAT, version: VERSION, encryption: "AES-256-GCM", kdf: "PBKDF2-SHA-256",
    iterations: ITERATIONS, salt: bytesToBase64(salt), iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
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
    const key = await keyFor(password, base64ToBytes(value.salt));
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: base64ToBytes(value.iv) }, key, base64ToBytes(value.ciphertext));
    return decoder.decode(plain);
  } catch { throw new Error("解密失败，请检查密码或备份内容"); }
}
