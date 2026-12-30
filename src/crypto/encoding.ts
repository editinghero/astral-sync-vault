const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export const ARMOR_HEADER_COMMENT = "<!-- astralsync:locked:v1 -->";
export const ARMOR_BEGIN = "-----BEGIN ASTRALSYNC ENCRYPTED-----";
export const ARMOR_END = "-----END ASTRALSYNC ENCRYPTED-----";
export const ARMOR_FOOTER_COMMENT =
  "<!-- Warning: Encrypted with AstralSync. A forgotten password cannot be recovered. -->";

const BASE64_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function utf8Encode(str: string): Uint8Array {
  return textEncoder.encode(str);
}

export function utf8Decode(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

const BASE64_LOOKUP = new Uint8Array(128);
BASE64_LOOKUP.fill(255);
for (let i = 0; i < BASE64_CHARS.length; i++) {
  BASE64_LOOKUP[BASE64_CHARS.charCodeAt(i)] = i;
}

export function toBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return "";
  if (typeof btoa === "function") {
    const CHUNK = 24576; // multiple of 3 for safe chunked encoding
    const parts: string[] = [];
    for (let off = 0; off < len; off += CHUNK) {
      const end = Math.min(len, off + CHUNK);
      const chars: string[] = new Array(end - off);
      for (let i = off; i < end; i++) {
        chars[i - off] = String.fromCharCode(bytes[i]);
      }
      parts.push(btoa(chars.join("")));
    }
    return parts.join("");
  }
  const chunks: string[] = [];
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i];
    const b = i + 1 < len ? bytes[i + 1] : 0;
    const c = i + 2 < len ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    chunks.push(
      BASE64_CHARS[(triple >> 18) & 63] +
        BASE64_CHARS[(triple >> 12) & 63] +
        (i + 1 < len ? BASE64_CHARS[(triple >> 6) & 63] : "=") +
        (i + 2 < len ? BASE64_CHARS[triple & 63] : "="),
    );
  }
  return chunks.join("");
}

export function fromBase64(input: string): Uint8Array {
  if (input.length === 0) return new Uint8Array(0);
  // Strip ASCII whitespace quickly before checking padding/characters.
  let clean = input;
  if (/[\s]/.test(input)) {
    clean = input.replace(/\s+/g, "");
  }
  if (clean.length === 0) return new Uint8Array(0);
  if (clean.length % 4 !== 0) {
    throw new Error("Invalid base64 encoding");
  }
  let pad = 0;
  if (clean.charCodeAt(clean.length - 1) === 61) {
    pad++;
    if (clean.charCodeAt(clean.length - 2) === 61) pad++;
  }
  const outLen = (clean.length / 4) * 3 - pad;
  const out = new Uint8Array(outLen);
  let oi = 0;
  const limit = clean.length;
  for (let i = 0; i < limit; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);
    const a = c0 < 128 ? BASE64_LOOKUP[c0] : 255;
    const b = c1 < 128 ? BASE64_LOOKUP[c1] : 255;
    const c = c2 === 61 ? 0 : c2 < 128 ? BASE64_LOOKUP[c2] : 255;
    const d = c3 === 61 ? 0 : c3 < 128 ? BASE64_LOOKUP[c3] : 255;
    if ((a | b | c | d) === 255 || (i + 4 < limit && (c2 === 61 || c3 === 61))) {
      throw new Error("Invalid base64 encoding");
    }
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    if (oi < outLen) out[oi++] = (triple >> 16) & 0xff;
    if (oi < outLen) out[oi++] = (triple >> 8) & 0xff;
    if (oi < outLen) out[oi++] = triple & 0xff;
  }
  return out;
}

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error("Invalid hex encoding");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function uint32ToBytesBE(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`uint32 out of range: ${value}`);
  }
  const b = new Uint8Array(4);
  b[0] = (value >>> 24) & 0xff;
  b[1] = (value >>> 16) & 0xff;
  b[2] = (value >>> 8) & 0xff;
  b[3] = value & 0xff;
  return b;
}

export function readUint32BE(bytes: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > bytes.length) {
    throw new Error("Truncated uint32 field");
  }
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

export function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function wrapLines(str: string, width = 76): string {
  const lines: string[] = [];
  for (let i = 0; i < str.length; i += width) {
    lines.push(str.slice(i, i + width));
  }
  return lines.join("\n");
}

export function armorEnvelope(envelopeBytes: Uint8Array): string {
  const b64 = wrapLines(toBase64(envelopeBytes), 76);
  return [
    ARMOR_HEADER_COMMENT,
    ARMOR_BEGIN,
    b64,
    ARMOR_END,
    ARMOR_FOOTER_COMMENT,
    "",
  ].join("\n");
}

export function isArmoredEnvelope(text: string): boolean {
  const beginIdx = text.indexOf(ARMOR_BEGIN);
  if (beginIdx === -1) return false;
  const endIdx = text.indexOf(ARMOR_END, beginIdx + ARMOR_BEGIN.length);
  return endIdx !== -1;
}

export function unarmorEnvelope(text: string): Uint8Array {
  const beginIdx = text.indexOf(ARMOR_BEGIN);
  if (beginIdx === -1) {
    throw new Error("Missing AstralSync armor BEGIN marker");
  }
  const contentStart = beginIdx + ARMOR_BEGIN.length;
  const endIdx = text.indexOf(ARMOR_END, contentStart);
  if (endIdx === -1) {
    throw new Error("Missing AstralSync armor END marker");
  }
  const payload = text.slice(contentStart, endIdx).trim();
  if (payload.length === 0) {
    throw new Error("Empty AstralSync armored payload");
  }
  return fromBase64(payload);
}

export function isMarkdownPath(path: string): boolean {
  return path.toLowerCase().endsWith(".md");
}

export function normalizeVaultPath(path: string): string {
  const p = path.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (p.split("/").some((seg) => seg === "..")) {
    throw new Error(`Invalid vault path traversal: ${path}`);
  }
  return p;
}

export function getParentFolder(path: string): string {
  const norm = normalizeVaultPath(path);
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? "" : norm.slice(0, idx);
}

export function getBaseName(path: string): string {
  const norm = normalizeVaultPath(path);
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? norm : norm.slice(idx + 1);
}

export function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}
