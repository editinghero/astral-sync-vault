import sodium from "libsodium-wrappers-sumo";
import {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_KDF_MEM_LIMIT,
  DEFAULT_KDF_OPS_LIMIT,
  type BootGateHeader,
  type EnvelopeHeader,
  type EnvelopePurpose,
  type KeySlot,
  type ParsedEnvelope,
  type ScopeType,
  type SyncVaultHeader,
} from "../types";
import {
  bytesEqual,
  concatBytes,
  fromBase64,
  readUint32BE,
  toBase64,
  toHex,
  uint32ToBytesBE,
  utf8Decode,
  utf8Encode,
} from "./encoding";

/**
 * Magic bytes: ASCII "ASENC\x00\x01\x00" (format version 1, rev 0)
 */
export const ENVELOPE_MAGIC = new Uint8Array([
  0x41, 0x53, 0x45, 0x4e, 0x43, 0x00, 0x01, 0x00,
]);

export const MAX_HEADER_BYTES = 1024 * 1024; // 1 MiB
export const DEK_BYTES = 32;
export const NONCE_BYTES = 24;
export const TAG_BYTES = 16;
export const SALT_BYTES = 16;
export const KDF_MIN_OPS = 1;
export const KDF_MIN_MEM = 8192;

const VALID_PURPOSES = new Set<EnvelopePurpose>([
  "lock-payload",
  "sync-blob",
  "sync-manifest",
  "export-archive",
]);

const VALID_SCOPE_TYPES = new Set<ScopeType>([
  "vault",
  "folder",
  "note",
  "sync",
  "export",
]);

let sodiumReadyPromise: Promise<typeof sodium> | null = null;

export async function getSodium(): Promise<typeof sodium> {
  if (!sodiumReadyPromise) {
    sodiumReadyPromise = sodium.ready.then(() => sodium);
  }
  return sodiumReadyPromise;
}

export async function randomBytes(length: number): Promise<Uint8Array> {
  const s = await getSodium();
  return s.randombytes_buf(length);
}

export async function randomIdHex(byteLength = 16): Promise<string> {
  return toHex(await randomBytes(byteLength));
}

export async function randomUuid(): Promise<string> {
  const bytes = await randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = toHex(bytes);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function zeroBytes(bytes: Uint8Array | null | undefined): void {
  if (!bytes) return;
  try {
    sodium.memzero(bytes);
  } catch {
    bytes.fill(0);
  }
}

export async function blake2b256Hex(data: Uint8Array): Promise<string> {
  const s = await getSodium();
  return toHex(s.crypto_generichash(32, data, null));
}

export function hasEnvelopeMagic(bytes: Uint8Array): boolean {
  if (bytes.length < ENVELOPE_MAGIC.length) return false;
  return bytesEqual(bytes.subarray(0, ENVELOPE_MAGIC.length), ENVELOPE_MAGIC);
}

function validateKdfParams(opsLimit: number, memLimit: number): void {
  if (!Number.isInteger(opsLimit) || opsLimit < KDF_MIN_OPS) {
    throw new Error(`Invalid Argon2id opsLimit: ${opsLimit}`);
  }
  if (!Number.isInteger(memLimit) || memLimit < KDF_MIN_MEM) {
    throw new Error(`Invalid Argon2id memLimit: ${memLimit}`);
  }
}

function validateKeySlot(slot: KeySlot): void {
  if (!slot || typeof slot !== "object") {
    throw new Error("Invalid key slot object");
  }
  if (typeof slot.slotId !== "string" || slot.slotId.length === 0) {
    throw new Error("Key slot missing slotId");
  }
  if (slot.type !== "password") {
    throw new Error(`Unsupported key slot type: ${String(slot.type)}`);
  }
  if (!slot.kdf || slot.kdf.alg !== "argon2id13") {
    throw new Error(`Unsupported KDF algorithm: ${String(slot.kdf?.alg)}`);
  }
  validateKdfParams(slot.kdf.opsLimit, slot.kdf.memLimit);
  const salt = fromBase64(slot.kdf.saltB64);
  if (salt.length !== SALT_BYTES) {
    throw new Error(`Invalid salt length: expected ${SALT_BYTES}, got ${salt.length}`);
  }
  const wrapNonce = fromBase64(slot.wrapNonceB64);
  if (wrapNonce.length !== NONCE_BYTES) {
    throw new Error(
      `Invalid wrapNonce length: expected ${NONCE_BYTES}, got ${wrapNonce.length}`,
    );
  }
  const wrappedDek = fromBase64(slot.wrappedDekB64);
  if (wrappedDek.length !== DEK_BYTES + TAG_BYTES) {
    throw new Error(
      `Invalid wrappedDek length: expected ${DEK_BYTES + TAG_BYTES}, got ${wrappedDek.length}`,
    );
  }
}

export function buildWrapAad(
  purpose: EnvelopePurpose | "sync-vault-header" | "boot-gate",
  scopeId: string,
  slot: Pick<KeySlot, "slotId" | "kdf">,
): Uint8Array {
  return utf8Encode(
    [
      "ASENC-WRAP-V1",
      purpose,
      scopeId,
      slot.slotId,
      slot.kdf.alg,
      String(slot.kdf.opsLimit),
      String(slot.kdf.memLimit),
      slot.kdf.saltB64,
    ].join("\0"),
  );
}

export async function deriveKek(
  password: string,
  salt: Uint8Array,
  opsLimit: number,
  memLimit: number,
): Promise<Uint8Array> {
  if (password.length === 0) {
    throw new Error("Password cannot be empty");
  }
  validateKdfParams(opsLimit, memLimit);
  if (salt.length !== SALT_BYTES) {
    throw new Error(`Invalid salt length: ${salt.length}`);
  }
  const s = await getSodium();
  const pwBytes = utf8Encode(password);
  try {
    return s.crypto_pwhash(
      DEK_BYTES,
      pwBytes,
      salt,
      opsLimit,
      memLimit,
      s.crypto_pwhash_ALG_ARGON2ID13,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Argon2id key derivation failed (ops=${opsLimit}, mem=${memLimit} bytes). On low-memory devices WASM allocation can fail: ${msg}`,
    );
  } finally {
    zeroBytes(pwBytes);
  }
}

export async function generateDek(): Promise<Uint8Array> {
  return randomBytes(DEK_BYTES);
}

export interface WrapDekOptions {
  purpose: EnvelopePurpose | "sync-vault-header" | "boot-gate";
  scopeId: string;
  password: string;
  dek: Uint8Array;
  opsLimit?: number;
  memLimit?: number;
  /** Optional deterministic inputs strictly for test vectors. Never reuse in production! */
  testOverrides?: {
    slotId: string;
    salt: Uint8Array;
    wrapNonce: Uint8Array;
  };
}

export async function wrapDekWithPassword(
  opts: WrapDekOptions,
): Promise<KeySlot> {
  if (opts.dek.length !== DEK_BYTES) {
    throw new Error(`DEK must be ${DEK_BYTES} bytes`);
  }
  const opsLimit = opts.opsLimit ?? DEFAULT_KDF_OPS_LIMIT;
  const memLimit = opts.memLimit ?? DEFAULT_KDF_MEM_LIMIT;
  validateKdfParams(opsLimit, memLimit);

  const s = await getSodium();
  const slotId = opts.testOverrides?.slotId ?? (await randomUuid());
  const salt = opts.testOverrides?.salt ?? s.randombytes_buf(SALT_BYTES);
  const wrapNonce =
    opts.testOverrides?.wrapNonce ?? s.randombytes_buf(NONCE_BYTES);
  const saltB64 = toBase64(salt);

  const kek = await deriveKek(opts.password, salt, opsLimit, memLimit);
  try {
    const kdf = {
      alg: "argon2id13" as const,
      opsLimit,
      memLimit,
      saltB64,
    };
    const aad = buildWrapAad(opts.purpose, opts.scopeId, { slotId, kdf });
    const wrappedDek = s.crypto_aead_xchacha20poly1305_ietf_encrypt(
      opts.dek,
      aad,
      null,
      wrapNonce,
      kek,
    );
    return {
      slotId,
      type: "password",
      kdf,
      wrapNonceB64: toBase64(wrapNonce),
      wrappedDekB64: toBase64(wrappedDek),
    };
  } finally {
    zeroBytes(kek);
  }
}

export async function unwrapDekWithPassword(
  purpose: EnvelopePurpose | "sync-vault-header" | "boot-gate",
  scopeId: string,
  keySlots: KeySlot[],
  password: string,
): Promise<Uint8Array> {
  if (!Array.isArray(keySlots) || keySlots.length === 0) {
    throw new Error("Envelope contains no key slots");
  }
  const s = await getSodium();
  let lastErr: unknown = null;
  for (const slot of keySlots) {
    validateKeySlot(slot);
    const salt = fromBase64(slot.kdf.saltB64);
    const wrapNonce = fromBase64(slot.wrapNonceB64);
    const wrappedDek = fromBase64(slot.wrappedDekB64);
    const kek = await deriveKek(
      password,
      salt,
      slot.kdf.opsLimit,
      slot.kdf.memLimit,
    );
    try {
      const aad = buildWrapAad(purpose, scopeId, slot);
      const dek = s.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null,
        wrappedDek,
        aad,
        wrapNonce,
        kek,
      );
      if (dek.length !== DEK_BYTES) {
        zeroBytes(dek);
        throw new Error("Unwrapped DEK has unexpected length");
      }
      return dek;
    } catch (err) {
      lastErr = err;
    } finally {
      zeroBytes(kek);
    }
  }
  throw new Error(
    `Wrong password or corrupted key slot (${lastErr instanceof Error ? lastErr.message : "authentication failed"})`,
  );
}

export function buildChunkAad(
  prefixBytes: Uint8Array,
  chunkIndex: number,
  isFinal: boolean,
): Uint8Array {
  return concatBytes(
    prefixBytes,
    uint32ToBytesBE(chunkIndex),
    new Uint8Array([isFinal ? 1 : 0]),
  );
}

export interface EncryptEnvelopeOptions {
  purpose: EnvelopePurpose;
  scopeId: string;
  scopeType: ScopeType;
  dek: Uint8Array;
  plaintext: Uint8Array;
  keySlots?: KeySlot[];
  chunkSize?: number;
  /** Optional deterministic nonces strictly for test vectors. Never reuse in production! */
  testChunkNonces?: Uint8Array[];
}

export async function encryptEnvelope(
  opts: EncryptEnvelopeOptions,
): Promise<Uint8Array> {
  if (!VALID_PURPOSES.has(opts.purpose)) {
    throw new Error(`Invalid envelope purpose: ${opts.purpose}`);
  }
  if (!VALID_SCOPE_TYPES.has(opts.scopeType)) {
    throw new Error(`Invalid scopeType: ${opts.scopeType}`);
  }
  if (opts.dek.length !== DEK_BYTES) {
    throw new Error(`DEK must be ${DEK_BYTES} bytes`);
  }
  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new Error(`Invalid chunkSize: ${chunkSize}`);
  }
  if (opts.keySlots) {
    for (const slot of opts.keySlots) validateKeySlot(slot);
  }

  const chunkCount = Math.max(1, Math.ceil(opts.plaintext.length / chunkSize));
  const header: EnvelopeHeader = {
    v: 1,
    purpose: opts.purpose,
    alg: "xchacha20poly1305-ietf",
    scopeId: opts.scopeId,
    scopeType: opts.scopeType,
    chunkSize,
    chunkCount,
    ...(opts.keySlots ? { keySlots: opts.keySlots } : {}),
  };

  const headerBytes = utf8Encode(JSON.stringify(header));
  if (headerBytes.length > MAX_HEADER_BYTES) {
    throw new Error("Envelope header exceeds maximum size");
  }
  const prefixBytes = concatBytes(
    ENVELOPE_MAGIC,
    uint32ToBytesBE(headerBytes.length),
    headerBytes,
  );

  const s = await getSodium();
  const parts: Uint8Array[] = [prefixBytes];
  for (let i = 0; i < chunkCount; i++) {
    const start = i * chunkSize;
    const end = Math.min(opts.plaintext.length, start + chunkSize);
    const slice = opts.plaintext.subarray(start, end);
    const nonce = opts.testChunkNonces?.[i] ?? s.randombytes_buf(NONCE_BYTES);
    if (nonce.length !== NONCE_BYTES) {
      throw new Error(`Chunk nonce must be ${NONCE_BYTES} bytes`);
    }
    const aad = buildChunkAad(prefixBytes, i, i === chunkCount - 1);
    const ct = s.crypto_aead_xchacha20poly1305_ietf_encrypt(
      slice,
      aad,
      null,
      nonce,
      opts.dek,
    );
    parts.push(nonce, uint32ToBytesBE(ct.length), ct);
  }
  return concatBytes(...parts);
}

export function parseEnvelopeHeader(rawBytes: Uint8Array): ParsedEnvelope {
  if (rawBytes.length < ENVELOPE_MAGIC.length + 4) {
    throw new Error("Truncated AstralSync envelope");
  }
  if (!hasEnvelopeMagic(rawBytes)) {
    throw new Error("Invalid AstralSync envelope magic bytes");
  }
  const headerLen = readUint32BE(rawBytes, ENVELOPE_MAGIC.length);
  if (headerLen === 0 || headerLen > MAX_HEADER_BYTES) {
    throw new Error(`Invalid AstralSync header length: ${headerLen}`);
  }
  const headerStart = ENVELOPE_MAGIC.length + 4;
  const headerEnd = headerStart + headerLen;
  if (headerEnd > rawBytes.length) {
    throw new Error("Truncated AstralSync header");
  }
  const headerBytes = rawBytes.subarray(headerStart, headerEnd);
  let header: EnvelopeHeader;
  try {
    header = JSON.parse(utf8Decode(headerBytes)) as EnvelopeHeader;
  } catch {
    throw new Error("Corrupted AstralSync header JSON");
  }
  if (!header || typeof header !== "object") {
    throw new Error("Invalid AstralSync header object");
  }
  if (header.v !== 1) {
    throw new Error(`Unsupported AstralSync envelope version: ${String(header.v)}`);
  }
  if (!VALID_PURPOSES.has(header.purpose)) {
    throw new Error(`Unknown AstralSync envelope purpose: ${String(header.purpose)}`);
  }
  if (header.alg !== "xchacha20poly1305-ietf") {
    throw new Error(`Unsupported encryption algorithm: ${String(header.alg)}`);
  }
  if (typeof header.scopeId !== "string" || header.scopeId.length === 0) {
    throw new Error("Envelope header missing scopeId");
  }
  if (!VALID_SCOPE_TYPES.has(header.scopeType)) {
    throw new Error(`Unknown scopeType: ${String(header.scopeType)}`);
  }
  if (!Number.isInteger(header.chunkSize) || header.chunkSize < 1) {
    throw new Error(`Invalid chunkSize: ${String(header.chunkSize)}`);
  }
  if (!Number.isInteger(header.chunkCount) || header.chunkCount < 1) {
    throw new Error(`Invalid chunkCount: ${String(header.chunkCount)}`);
  }
  if (header.keySlots !== undefined) {
    if (!Array.isArray(header.keySlots)) {
      throw new Error("Envelope keySlots must be an array");
    }
    for (const slot of header.keySlots) validateKeySlot(slot);
  }
  return {
    header,
    headerBytes,
    prefixBytes: rawBytes.subarray(0, headerEnd),
    chunksOffset: headerEnd,
    rawBytes,
  };
}

export async function decryptEnvelopeWithDek(
  rawBytes: Uint8Array,
  dek: Uint8Array,
  expectedPurpose?: EnvelopePurpose,
): Promise<{ header: EnvelopeHeader; plaintext: Uint8Array }> {
  if (dek.length !== DEK_BYTES) {
    throw new Error(`DEK must be ${DEK_BYTES} bytes`);
  }
  const parsed = parseEnvelopeHeader(rawBytes);
  if (expectedPurpose && parsed.header.purpose !== expectedPurpose) {
    throw new Error(
      `Envelope purpose mismatch: expected ${expectedPurpose}, got ${parsed.header.purpose}`,
    );
  }
  const s = await getSodium();
  const plainChunks: Uint8Array[] = [];
  let offset = parsed.chunksOffset;

  try {
    for (let i = 0; i < parsed.header.chunkCount; i++) {
      if (offset + NONCE_BYTES + 4 > rawBytes.length) {
        throw new Error(`Truncated chunk header at chunk ${i}`);
      }
      const nonce = rawBytes.subarray(offset, offset + NONCE_BYTES);
      offset += NONCE_BYTES;
      const ctLen = readUint32BE(rawBytes, offset);
      offset += 4;
      if (ctLen < TAG_BYTES || offset + ctLen > rawBytes.length) {
        throw new Error(`Invalid or truncated ciphertext length at chunk ${i}`);
      }
      const ct = rawBytes.subarray(offset, offset + ctLen);
      offset += ctLen;
      const aad = buildChunkAad(
        parsed.prefixBytes,
        i,
        i === parsed.header.chunkCount - 1,
      );
      let pt: Uint8Array;
      try {
        pt = s.crypto_aead_xchacha20poly1305_ietf_decrypt(
          null,
          ct,
          aad,
          nonce,
          dek,
        );
      } catch {
        throw new Error(
          `Authentication failed on chunk ${i}: wrong key or tampered/corrupted data`,
        );
      }
      plainChunks.push(pt);
    }
    if (offset !== rawBytes.length) {
      throw new Error(
        `Trailing unexpected bytes after final chunk (${rawBytes.length - offset} bytes)`,
      );
    }
    const plaintext = concatBytes(...plainChunks);
    return { header: parsed.header, plaintext };
  } catch (err) {
    for (const c of plainChunks) zeroBytes(c);
    throw err;
  } finally {
    // plainChunks copies are now merged into plaintext; zero temporary chunk buffers if >1
    if (plainChunks.length > 1) {
      for (const c of plainChunks) zeroBytes(c);
    }
  }
}

export async function decryptEnvelopeWithPassword(
  rawBytes: Uint8Array,
  password: string,
  expectedPurpose?: EnvelopePurpose,
): Promise<{ header: EnvelopeHeader; plaintext: Uint8Array }> {
  const parsed = parseEnvelopeHeader(rawBytes);
  if (expectedPurpose && parsed.header.purpose !== expectedPurpose) {
    throw new Error(
      `Envelope purpose mismatch: expected ${expectedPurpose}, got ${parsed.header.purpose}`,
    );
  }
  if (!parsed.header.keySlots || parsed.header.keySlots.length === 0) {
    throw new Error(
      "Envelope does not contain embedded keySlots; provide the external vault header",
    );
  }
  const dek = await unwrapDekWithPassword(
    parsed.header.purpose,
    parsed.header.scopeId,
    parsed.header.keySlots,
    password,
  );
  try {
    return await decryptEnvelopeWithDek(rawBytes, dek, expectedPurpose);
  } finally {
    zeroBytes(dek);
  }
}

export async function createSyncVaultHeader(
  password: string,
  opsLimit = DEFAULT_KDF_OPS_LIMIT,
  memLimit = DEFAULT_KDF_MEM_LIMIT,
): Promise<{ vaultHeader: SyncVaultHeader; syncDek: Uint8Array }> {
  const scopeId = await randomUuid();
  const syncDek = await generateDek();
  const slot = await wrapDekWithPassword({
    purpose: "sync-vault-header",
    scopeId,
    password,
    dek: syncDek,
    opsLimit,
    memLimit,
  });
  return {
    vaultHeader: {
      v: 1,
      purpose: "sync-vault-header",
      scopeId,
      scopeType: "sync",
      keySlots: [slot],
    },
    syncDek,
  };
}

export async function unlockSyncVaultHeader(
  vaultHeader: SyncVaultHeader,
  password: string,
): Promise<Uint8Array> {
  if (!vaultHeader || vaultHeader.v !== 1 || vaultHeader.purpose !== "sync-vault-header") {
    throw new Error("Invalid sync vault header");
  }
  return unwrapDekWithPassword(
    "sync-vault-header",
    vaultHeader.scopeId,
    vaultHeader.keySlots,
    password,
  );
}

export async function createBootGateHeader(
  password: string,
  opsLimit = DEFAULT_KDF_OPS_LIMIT,
  memLimit = DEFAULT_KDF_MEM_LIMIT,
): Promise<BootGateHeader> {
  const scopeId = await randomUuid();
  const verifier = await generateDek();
  try {
    const slot = await wrapDekWithPassword({
      purpose: "boot-gate",
      scopeId,
      password,
      dek: verifier,
      opsLimit,
      memLimit,
    });
    return {
      v: 1,
      purpose: "boot-gate",
      scopeId,
      keySlots: [slot],
    };
  } finally {
    zeroBytes(verifier);
  }
}

export async function verifyBootGatePassword(
  header: BootGateHeader,
  password: string,
): Promise<boolean> {
  if (!header || header.v !== 1 || header.purpose !== "boot-gate") {
    return false;
  }
  try {
    const token = await unwrapDekWithPassword(
      "boot-gate",
      header.scopeId,
      header.keySlots,
      password,
    );
    zeroBytes(token);
    return true;
  } catch {
    return false;
  }
}

export async function benchmarkArgon2id(
  opsLimit = DEFAULT_KDF_OPS_LIMIT,
  memLimit = DEFAULT_KDF_MEM_LIMIT,
): Promise<{ opsLimit: number; memLimit: number; durationMs: number }> {
  const salt = await randomBytes(SALT_BYTES);
  const start = performance.now();
  const kek = await deriveKek("astralsync-benchmark-password", salt, opsLimit, memLimit);
  const durationMs = performance.now() - start;
  zeroBytes(kek);
  return { opsLimit, memLimit, durationMs };
}
