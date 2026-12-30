#!/usr/bin/env node
/**
 * AstralSync Offline Decryption Script (Zero Obsidian Dependency)
 * Requires: Node.js + libsodium-wrappers-sumo
 *
 * Usage:
 *   node scripts/offline-decrypt.mjs <input-file> [output-file]
 *   node scripts/offline-decrypt.mjs <sync-blob-or-manifest> [output-file] --vault-header astralsync.vault.json
 *   node scripts/offline-decrypt.mjs <pack-blob.asb> --extract-pack <out-dir> --vault-header astralsync.vault.json
 *   node scripts/offline-decrypt.mjs <backup.asexport> --extract-export <out-dir>
 *   echo -n "mypassword" | node scripts/offline-decrypt.mjs <input-file> [output-file] --password-stdin
 *
 * Warning: A forgotten password means the data cannot be recovered.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import sodium from "libsodium-wrappers-sumo";

const ENVELOPE_MAGIC = new Uint8Array([0x41, 0x53, 0x45, 0x4e, 0x43, 0x00, 0x01, 0x00]);
const PACK_MAGIC = new Uint8Array([0x41, 0x53, 0x50, 0x4b, 0x00, 0x01, 0x00, 0x00]);
const ARMOR_BEGIN = "-----BEGIN ASTRALSYNC ENCRYPTED-----";
const ARMOR_END = "-----END ASTRALSYNC ENCRYPTED-----";
const NONCE_BYTES = 24;
const TAG_BYTES = 16;
const DEK_BYTES = 32;
const MAX_HEADER_BYTES = 1024 * 1024;

function readUint32BE(buf, off) {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

function uint32BE(n) {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

function concatBytes(...arrs) {
  let len = 0;
  for (const a of arrs) len += a.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const a of arrs) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function unwrapArmorIfPresent(rawBytes) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    const bi = text.indexOf(ARMOR_BEGIN);
    if (bi !== -1) {
      const start = bi + ARMOR_BEGIN.length;
      const ei = text.indexOf(ARMOR_END, start);
      if (ei === -1) throw new Error("Truncated AstralSync armor END marker");
      const b64 = text.slice(start, ei).replace(/\s+/g, "");
      return new Uint8Array(Buffer.from(b64, "base64"));
    }
  } catch {
    // Raw binary file (not UTF-8 armored markdown)
  }
  return rawBytes;
}

function buildWrapAad(purpose, scopeId, slot) {
  return new TextEncoder().encode(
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

async function promptPassword(fromStdin) {
  if (fromStdin) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  }
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
      terminal: true,
    });
    const orig = rl._writeToOutput;
    rl._writeToOutput = function (str) {
      if (str.includes("\n") || str.includes("\r")) orig.call(rl, "\n");
      else if (rl.stdoutMuted) orig.call(rl, "");
      else orig.call(rl, str);
    };
    process.stderr.write("Enter AstralSync password: ");
    rl.stdoutMuted = true;
    rl.question("", (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

function unwrapDek(purpose, scopeId, keySlots, password) {
  const pwBytes = new TextEncoder().encode(password);
  let lastErr = null;
  try {
    for (const slot of keySlots) {
      if (slot.type !== "password" || slot.kdf?.alg !== "argon2id13") continue;
      const salt = new Uint8Array(Buffer.from(slot.kdf.saltB64, "base64"));
      const wrapNonce = new Uint8Array(Buffer.from(slot.wrapNonceB64, "base64"));
      const wrappedDek = new Uint8Array(Buffer.from(slot.wrappedDekB64, "base64"));
      const kek = sodium.crypto_pwhash(
        DEK_BYTES,
        pwBytes,
        salt,
        slot.kdf.opsLimit,
        slot.kdf.memLimit,
        sodium.crypto_pwhash_ALG_ARGON2ID13,
      );
      try {
        const aad = buildWrapAad(purpose, scopeId, slot);
        return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, wrappedDek, aad, wrapNonce, kek);
      } catch (err) {
        lastErr = err;
      } finally {
        sodium.memzero(kek);
      }
    }
  } finally {
    sodium.memzero(pwBytes);
  }
  throw new Error(`Decryption failed: wrong password or corrupted key slot (${lastErr?.message ?? "auth failed"})`);
}

function decryptEnvelope(envBytes, dek) {
  if (envBytes.length < 12) throw new Error("Truncated envelope");
  for (let i = 0; i < 8; i++) {
    if (envBytes[i] !== ENVELOPE_MAGIC[i]) throw new Error("Invalid ASENC magic bytes");
  }
  const headerLen = readUint32BE(envBytes, 8);
  if (headerLen === 0 || headerLen > MAX_HEADER_BYTES || 12 + headerLen > envBytes.length) {
    throw new Error("Invalid or truncated envelope header");
  }
  const prefix = envBytes.subarray(0, 12 + headerLen);
  const header = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(envBytes.subarray(12, 12 + headerLen)));
  if (header.v !== 1 || header.alg !== "xchacha20poly1305-ietf") {
    throw new Error(`Unsupported version/alg: v=${header.v}, alg=${header.alg}`);
  }
  let off = 12 + headerLen;
  const plainChunks = [];
  for (let i = 0; i < header.chunkCount; i++) {
    if (off + NONCE_BYTES + 4 > envBytes.length) throw new Error(`Truncated chunk ${i}`);
    const nonce = envBytes.subarray(off, off + NONCE_BYTES);
    off += NONCE_BYTES;
    const ctLen = readUint32BE(envBytes, off);
    off += 4;
    if (ctLen < TAG_BYTES || off + ctLen > envBytes.length) throw new Error(`Invalid chunk ${i} length`);
    const ct = envBytes.subarray(off, off + ctLen);
    off += ctLen;
    const aad = concatBytes(prefix, uint32BE(i), new Uint8Array([i === header.chunkCount - 1 ? 1 : 0]));
    const pt = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ct, aad, nonce, dek);
    plainChunks.push(pt);
  }
  if (off !== envBytes.length) {
    throw new Error(`Unexpected trailing bytes: ${envBytes.length - off}`);
  }
  return { header, plaintext: concatBytes(...plainChunks) };
}

function hasPackMagic(bytes) {
  if (bytes.length < PACK_MAGIC.length) return false;
  for (let i = 0; i < PACK_MAGIC.length; i++) {
    if (bytes[i] !== PACK_MAGIC[i]) return false;
  }
  return true;
}

function extractPackToDir(packBytes, outDir) {
  if (packBytes.length < 12 || !hasPackMagic(packBytes)) {
    throw new Error("Decrypted payload is not an AstralSync ASPK pack block.");
  }
  const entryCount = readUint32BE(packBytes, 8);
  let off = 12;
  fs.mkdirSync(outDir, { recursive: true });
  for (let i = 0; i < entryCount; i++) {
    if (off + 4 > packBytes.length) throw new Error(`Truncated pack pathLen at index ${i}`);
    const pathLen = readUint32BE(packBytes, off);
    off += 4;
    if (pathLen === 0 || off + pathLen > packBytes.length) throw new Error(`Invalid pack path at index ${i}`);
    const relPath = new TextDecoder("utf-8", { fatal: true }).decode(packBytes.subarray(off, off + pathLen));
    off += pathLen;
    const safeRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!safeRel || safeRel.split("/").some((s) => s === "..")) {
      throw new Error(`Refusing path traversal in pack: ${relPath}`);
    }
    if (off + 4 > packBytes.length) throw new Error(`Truncated pack dataLen at index ${i}`);
    const dataLen = readUint32BE(packBytes, off);
    off += 4;
    if (off + dataLen > packBytes.length) throw new Error(`Truncated pack data at index ${i}`);
    const data = packBytes.subarray(off, off + dataLen);
    off += dataLen;
    const dest = path.join(outDir, safeRel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  }
  if (off !== packBytes.length) {
    throw new Error(`Unexpected trailing bytes in pack: ${packBytes.length - off}`);
  }
  return entryCount;
}

function parseArgs(argv) {
  const args = { input: "", output: "", vaultHeader: "", extractDir: "", extractPackDir: "", passwordStdin: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--vault-header") args.vaultHeader = argv[++i] ?? "";
    else if (argv[i] === "--extract-export") args.extractDir = argv[++i] ?? "";
    else if (argv[i] === "--extract-pack") args.extractPackDir = argv[++i] ?? "";
    else if (argv[i] === "--password-stdin") args.passwordStdin = true;
    else positional.push(argv[i]);
  }
  args.input = positional[0] ?? "";
  args.output = positional[1] ?? "";
  return args;
}

async function main() {
  await sodium.ready;
  const args = parseArgs(process.argv.slice(2));
  if (!args.input) {
    process.stderr.write(
      "Usage: node scripts/offline-decrypt.mjs <input-file> [output-file] [--vault-header astralsync.vault.json] [--extract-pack <dir>] [--extract-export <dir>] [--password-stdin]\n",
    );
    process.exit(1);
  }

  const rawFile = new Uint8Array(fs.readFileSync(args.input));
  const envBytes = unwrapArmorIfPresent(rawFile);
  if (envBytes.length < 12) throw new Error("Input file is too short to be an AstralSync envelope.");
  const headerLen = readUint32BE(envBytes, 8);
  const header = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(envBytes.subarray(12, 12 + headerLen)));

  const password = await promptPassword(args.passwordStdin);
  if (!password) throw new Error("Password cannot be empty.");

  let dek;
  if (args.vaultHeader) {
    const vh = JSON.parse(fs.readFileSync(args.vaultHeader, "utf8"));
    dek = unwrapDek("sync-vault-header", vh.scopeId, vh.keySlots, password);
  } else if (header.keySlots && header.keySlots.length > 0) {
    dek = unwrapDek(header.purpose, header.scopeId, header.keySlots, password);
  } else {
    throw new Error("Envelope has no embedded keySlots. Pass --vault-header astralsync.vault.json");
  }

  try {
    const { plaintext } = decryptEnvelope(envBytes, dek);
    try {
      if (args.extractPackDir) {
        const count = extractPackToDir(plaintext, args.extractPackDir);
        process.stderr.write(`Extracted ${count} packed file(s) to ${args.extractPackDir}\n`);
      } else if (args.extractDir) {
        if (header.purpose !== "export-archive") {
          throw new Error(`Expected export-archive, got ${header.purpose}`);
        }
        const archive = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
        fs.mkdirSync(args.extractDir, { recursive: true });
        for (const f of archive.files) {
          const safeRel = f.logicalPath.replace(/\\/g, "/").replace(/^\/+/, "");
          if (safeRel.split("/").some((s) => s === "..")) {
            throw new Error(`Refusing path traversal in archive: ${f.logicalPath}`);
          }
          const dest = path.join(args.extractDir, safeRel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, Buffer.from(f.dataB64, "base64"));
        }
        process.stderr.write(`Extracted ${archive.files.length} file(s) to ${args.extractDir}\n`);
      } else if (args.output) {
        fs.mkdirSync(path.dirname(path.resolve(args.output)), { recursive: true });
        fs.writeFileSync(args.output, plaintext);
        process.stderr.write(`Decrypted (${header.purpose}, ${plaintext.length} bytes) -> ${args.output}\n`);
        if (hasPackMagic(plaintext)) {
          process.stderr.write("Note: This blob is an ASPK small-file pack block. Re-run with --extract-pack <dir> to extract individual files.\n");
        }
      } else {
        process.stdout.write(plaintext);
      }
    } finally {
      sodium.memzero(plaintext);
    }
  } finally {
    sodium.memzero(dek);
  }
}

main().catch((err) => {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
});
