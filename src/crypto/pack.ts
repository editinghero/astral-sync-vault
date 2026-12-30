import {
  concatBytes,
  normalizeVaultPath,
  readUint32BE,
  uint32ToBytesBE,
  utf8Decode,
  utf8Encode,
} from "./encoding";

/**
 * Magic bytes for AstralSync multi-file binary pack block:
 * ASCII "ASPK\x00\x01\x00\x00" (format v1).
 *
 * Pack blocks are ONLY stored inside an ASENC v1 envelope encrypted with
 * Argon2id-wrapped syncDEK + XChaCha20-Poly1305-IETF. No plaintext metadata
 * ever touches remote storage or unencrypted headers.
 *
 * Binary layout (big-endian unsigned integers):
 *   [0..8)   MAGIC ("ASPK\0\x01\0\0")
 *   [8..12)  entryCount (uint32)
 *   For each entry:
 *     pathLen (uint32)
 *     pathUtf8 (pathLen bytes)
 *     dataLen (uint32)
 *     data (dataLen raw bytes — no base64, no UTF-8 conversion)
 */
export const PACK_MAGIC = new Uint8Array([
  0x41, 0x53, 0x50, 0x4b, 0x00, 0x01, 0x00, 0x00,
]);

export const PACK_HEADER_BYTES = PACK_MAGIC.length + 4;

export interface PackInputEntry {
  logicalPath: string;
  data: Uint8Array;
}

export interface PackEntryLocation {
  packOffset: number;
  packLength: number;
}

export interface ParsedPackEntry {
  logicalPath: string;
  packOffset: number;
  packLength: number;
  data: Uint8Array;
}

export function hasPackMagic(bytes: Uint8Array): boolean {
  if (bytes.length < PACK_MAGIC.length) return false;
  for (let i = 0; i < PACK_MAGIC.length; i++) {
    if (bytes[i] !== PACK_MAGIC[i]) return false;
  }
  return true;
}

export function estimatePackedEntrySize(logicalPath: string, dataLength: number): number {
  const norm = normalizeVaultPath(logicalPath);
  return 4 + utf8Encode(norm).length + 4 + dataLength;
}

export function buildPack(entries: PackInputEntry[]): {
  packBytes: Uint8Array;
  locations: Map<string, PackEntryLocation>;
} {
  const sorted = [...entries]
    .map((e) => ({
      logicalPath: normalizeVaultPath(e.logicalPath),
      data: e.data,
    }))
    .sort((a, b) => a.logicalPath.localeCompare(b.logicalPath));

  const seen = new Set<string>();
  const parts: Uint8Array[] = [PACK_MAGIC, uint32ToBytesBE(sorted.length)];
  const locations = new Map<string, PackEntryLocation>();
  let offset = PACK_HEADER_BYTES;

  for (const entry of sorted) {
    if (!entry.logicalPath) {
      throw new Error("Pack entry path cannot be empty");
    }
    if (seen.has(entry.logicalPath)) {
      throw new Error(`Duplicate path in pack: ${entry.logicalPath}`);
    }
    seen.add(entry.logicalPath);

    const pathBytes = utf8Encode(entry.logicalPath);
    parts.push(
      uint32ToBytesBE(pathBytes.length),
      pathBytes,
      uint32ToBytesBE(entry.data.byteLength),
      entry.data,
    );
    const dataOffset = offset + 4 + pathBytes.length + 4;
    locations.set(entry.logicalPath, {
      packOffset: dataOffset,
      packLength: entry.data.byteLength,
    });
    offset = dataOffset + entry.data.byteLength;
  }

  return {
    packBytes: concatBytes(...parts),
    locations,
  };
}

export function parsePackEntries(packBytes: Uint8Array): ParsedPackEntry[] {
  if (packBytes.length < PACK_HEADER_BYTES) {
    throw new Error("Truncated AstralSync pack block");
  }
  if (!hasPackMagic(packBytes)) {
    throw new Error("Invalid AstralSync pack magic bytes");
  }
  const entryCount = readUint32BE(packBytes, PACK_MAGIC.length);
  let offset = PACK_HEADER_BYTES;
  const out: ParsedPackEntry[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < entryCount; i++) {
    if (offset + 4 > packBytes.length) {
      throw new Error(`Truncated pack entry path length at index ${i}`);
    }
    const pathLen = readUint32BE(packBytes, offset);
    offset += 4;
    if (pathLen === 0 || offset + pathLen > packBytes.length) {
      throw new Error(`Invalid or truncated pack path at index ${i}`);
    }
    const rawPath = utf8Decode(packBytes.subarray(offset, offset + pathLen));
    const logicalPath = normalizeVaultPath(rawPath);
    if (!logicalPath || seen.has(logicalPath)) {
      throw new Error(`Invalid or duplicate pack path at index ${i}: ${rawPath}`);
    }
    seen.add(logicalPath);
    offset += pathLen;

    if (offset + 4 > packBytes.length) {
      throw new Error(`Truncated pack entry data length at index ${i}`);
    }
    const dataLen = readUint32BE(packBytes, offset);
    offset += 4;
    if (offset + dataLen > packBytes.length) {
      throw new Error(`Truncated pack entry payload at index ${i} (${logicalPath})`);
    }
    const dataOffset = offset;
    const data = packBytes.subarray(dataOffset, dataOffset + dataLen);
    offset += dataLen;

    out.push({
      logicalPath,
      packOffset: dataOffset,
      packLength: dataLen,
      data,
    });
  }

  if (offset !== packBytes.length) {
    throw new Error(
      `Trailing unexpected bytes in pack block (${packBytes.length - offset} bytes)`,
    );
  }
  return out;
}

export function extractFileFromPack(
  packBytes: Uint8Array,
  expectedPath: string,
  expectedSize: number,
  expectedOffset?: number,
): Uint8Array {
  const normPath = normalizeVaultPath(expectedPath);
  const entries = parsePackEntries(packBytes);
  const match = entries.find((e) => e.logicalPath === normPath);
  if (!match) {
    throw new Error(`File "${normPath}" not found inside pack block`);
  }
  if (expectedOffset !== undefined && match.packOffset !== expectedOffset) {
    throw new Error(
      `Pack offset mismatch for "${normPath}" (expected ${expectedOffset}, got ${match.packOffset})`,
    );
  }
  if (match.packLength !== expectedSize) {
    throw new Error(
      `Pack length mismatch for "${normPath}" (expected ${expectedSize}, got ${match.packLength})`,
    );
  }
  return new Uint8Array(match.data);
}
