/**
 * Generates deterministic AstralSync v1 test vectors (docs/TEST_VECTORS.json & .md).
 * WARNING: Fixed salts, nonces, and DEKs are used ONLY for interoperability test vectors.
 * Production code ALWAYS generates random salts, nonces, and DEKs via libsodium CSPRNG.
 */
import fs from "node:fs";
import path from "node:path";
import sodium from "libsodium-wrappers-sumo";

const MAGIC = new Uint8Array([0x41, 0x53, 0x45, 0x4e, 0x43, 0x00, 0x01, 0x00]);
const ARMOR_BEGIN = "-----BEGIN ASTRALSYNC ENCRYPTED-----";
const ARMOR_END = "-----END ASTRALSYNC ENCRYPTED-----";

function u32(n) {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

function concat(...arrs) {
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

function wrapB64(b64, width = 76) {
  const lines = [];
  for (let i = 0; i < b64.length; i += width) lines.push(b64.slice(i, i + width));
  return lines.join("\n");
}

async function main() {
  await sodium.ready;

  // Deterministic vector parameters (NOT for production use!)
  const password = "correct horse battery staple";
  const scopeId = "00000000-0000-4000-8000-000000000001";
  const slotId = "00000000-0000-4000-8000-000000000002";
  const salt = new Uint8Array(16).fill(0x11);
  const wrapNonce = new Uint8Array(24).fill(0x22);
  const chunkNonce = new Uint8Array(24).fill(0x33);
  const dek = new Uint8Array(32).fill(0x44);
  const opsLimit = 3;
  const memLimit = 64 * 1024 * 1024;
  const saltB64 = Buffer.from(salt).toString("base64");

  const kek = sodium.crypto_pwhash(
    32,
    new TextEncoder().encode(password),
    salt,
    opsLimit,
    memLimit,
    sodium.crypto_pwhash_ALG_ARGON2ID13,
  );
  const wrapAad = new TextEncoder().encode(
    ["ASENC-WRAP-V1", "lock-payload", scopeId, slotId, "argon2id13", String(opsLimit), String(memLimit), saltB64].join("\0"),
  );
  const wrappedDek = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(dek, wrapAad, null, wrapNonce, kek);
  const plaintextStr = "# Test Vector\nHello AstralSync v1! Formula: $E = mc^2$.\nLink: [[Daily Note]].\n";
  const plaintext = new TextEncoder().encode(plaintextStr);

  const header = {
    v: 1,
    purpose: "lock-payload",
    alg: "xchacha20poly1305-ietf",
    scopeId,
    scopeType: "note",
    chunkSize: 1048576,
    chunkCount: 1,
    keySlots: [
      {
        slotId,
        type: "password",
        kdf: { alg: "argon2id13", opsLimit, memLimit, saltB64 },
        wrapNonceB64: Buffer.from(wrapNonce).toString("base64"),
        wrappedDekB64: Buffer.from(wrappedDek).toString("base64"),
      },
    ],
  };

  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const prefix = concat(MAGIC, u32(headerBytes.length), headerBytes);
  const chunkAad = concat(prefix, u32(0), new Uint8Array([1]));
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, chunkAad, null, chunkNonce, dek);
  const envelope = concat(prefix, chunkNonce, u32(ct.length), ct);
  const envelopeB64 = Buffer.from(envelope).toString("base64");
  const armored = [
    "<!-- astralsync:locked:v1 -->",
    ARMOR_BEGIN,
    wrapB64(envelopeB64, 76),
    ARMOR_END,
    "<!-- Warning: Encrypted with AstralSync. A forgotten password cannot be recovered. -->",
    "",
  ].join("\n");

  const vectorObj = {
    warning: "TEST VECTOR ONLY — fixed salts/nonces/DEKs must NEVER be reused in production.",
    formatVersion: 1,
    vectors: [
      {
        name: "lock-payload-argon2id-64mib-3iter-single-chunk",
        password,
        scopeId,
        slotId,
        opsLimit,
        memLimit,
        saltHex: Buffer.from(salt).toString("hex"),
        wrapNonceHex: Buffer.from(wrapNonce).toString("hex"),
        chunkNonceHex: Buffer.from(chunkNonce).toString("hex"),
        dekHex: Buffer.from(dek).toString("hex"),
        derivedKekHex: Buffer.from(kek).toString("hex"),
        plaintextUtf8: plaintextStr,
        blake2b256PlaintextHex: Buffer.from(sodium.crypto_generichash(32, plaintext, null)).toString("hex"),
        envelopeBase64: envelopeB64,
        envelopeBlake2b256Hex: Buffer.from(sodium.crypto_generichash(32, envelope, null)).toString("hex"),
        armoredMarkdown: armored,
      },
    ],
  };

  const outDir = path.resolve(process.argv[2] ?? "docs");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "TEST_VECTORS.json"), JSON.stringify(vectorObj, null, 2) + "\n");
  fs.writeFileSync(
    path.join(outDir, "TEST_VECTORS.md"),
    `# AstralSync v1 Deterministic Test Vectors

> **Warning**: Fixed salts, nonces, and DEKs below are strictly for verifying cross-implementation decryption. Never reuse them in real encryption.

## Vector 1: \`lock-payload-argon2id-64mib-3iter-single-chunk\`
- **Password**: \`${password}\`
- **KDF**: Argon2id v1.3 (\`opsLimit = ${opsLimit}\`, \`memLimit = ${memLimit}\` / 64 MiB)
- **Salt (hex)**: \`${vectorObj.vectors[0].saltHex}\`
- **Derived KEK (hex)**: \`${vectorObj.vectors[0].derivedKekHex}\`
- **DEK (hex)**: \`${vectorObj.vectors[0].dekHex}\`
- **Plaintext BLAKE2b-256**: \`${vectorObj.vectors[0].blake2b256PlaintextHex}\`
- **Envelope BLAKE2b-256**: \`${vectorObj.vectors[0].envelopeBlake2b256Hex}\`

Full JSON payload (including \`envelopeBase64\` and \`armoredMarkdown\`): [TEST_VECTORS.json](./TEST_VECTORS.json)
`,
  );
  sodium.memzero(kek);
  console.log("Generated docs/TEST_VECTORS.json and docs/TEST_VECTORS.md");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
