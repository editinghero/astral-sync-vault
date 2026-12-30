import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import os from "node:os";

import {
  armorEnvelope,
  blake2b256Hex,
  createEncryptedExportArchive,
  createSyncVaultHeader,
  decryptEnvelopeWithDek,
  decryptEnvelopeWithPassword,
  encryptEnvelope,
  extractEncryptedExportArchive,
  fromBase64,
  fromHex,
  generateDek,
  isArmoredEnvelope,
  parseEnvelopeHeader,
  randomUuid,
  unarmorEnvelope,
  unlockSyncVaultHeader,
  utf8Decode,
  utf8Encode,
  wrapDekWithPassword,
} from "../.test-dist/core.mjs";

const TEST_OPS = 2;
const TEST_MEM = 8 * 1024 * 1024; // fast for unit tests; vectors test full 64 MiB / 3 iter!

test("encrypt/decrypt round-trip for text, empty file, binary, and multi-chunk", async () => {
  const pw = "test-strong-passphrase-123";
  for (const label of ["text", "empty", "binary", "multichunk"]) {
    const scopeId = await randomUuid();
    const dek = await generateDek();
    const slot = await wrapDekWithPassword({
      purpose: "lock-payload",
      scopeId,
      password: pw,
      dek,
      opsLimit: TEST_OPS,
      memLimit: TEST_MEM,
    });
    let pt;
    let chunkSize = 1024 * 1024;
    if (label === "text") pt = utf8Encode("Hello journal $E=mc^2$ [[Home]]\nLine 2");
    else if (label === "empty") pt = new Uint8Array(0);
    else if (label === "binary") pt = new Uint8Array([0, 1, 2, 255, 254, 128, 42]);
    else {
      pt = new Uint8Array(2500);
      for (let i = 0; i < pt.length; i++) pt[i] = i % 251;
      chunkSize = 700; // forces 4 chunks
    }

    const env = await encryptEnvelope({
      purpose: "lock-payload",
      scopeId,
      scopeType: "note",
      dek,
      plaintext: pt,
      keySlots: [slot],
      chunkSize,
    });

    const parsed = parseEnvelopeHeader(env);
    assert.equal(parsed.header.v, 1);
    assert.equal(parsed.header.chunkCount, Math.max(1, Math.ceil(pt.length / chunkSize)));

    const dec = await decryptEnvelopeWithPassword(env, pw, "lock-payload");
    assert.deepEqual(dec.plaintext, pt);

    // Armored markdown round-trip
    const armored = armorEnvelope(env);
    assert.equal(isArmoredEnvelope(armored), true);
    const unarmored = unarmorEnvelope(armored);
    assert.deepEqual(unarmored, env);
  }
});

test("wrong password and corruption/tampering attacks all fail", async () => {
  const pw = "right-password";
  const scopeId = await randomUuid();
  const dek = await generateDek();
  const slot = await wrapDekWithPassword({
    purpose: "lock-payload",
    scopeId,
    password: pw,
    dek,
    opsLimit: TEST_OPS,
    memLimit: TEST_MEM,
  });
  const pt = utf8Encode("Super secret diary entry.");
  const env = await encryptEnvelope({
    purpose: "lock-payload",
    scopeId,
    scopeType: "note",
    dek,
    plaintext: pt,
    keySlots: [slot],
  });

  // 1. Wrong password
  await assert.rejects(() => decryptEnvelopeWithPassword(env, "wrong-password"), /Wrong password/);

  // 2. Purpose mismatch
  await assert.rejects(() => decryptEnvelopeWithPassword(env, pw, "sync-blob"), /purpose mismatch/);

  // 3. Ciphertext bit flip
  const flipped = new Uint8Array(env);
  flipped[flipped.length - 5] ^= 0x01;
  await assert.rejects(() => decryptEnvelopeWithPassword(flipped, pw), /Authentication failed/);

  // 4. Truncation
  await assert.rejects(
    () => decryptEnvelopeWithPassword(env.subarray(0, env.length - 1), pw),
    /truncated|Invalid/,
  );

  // 5. Trailing garbage
  const withTrailing = new Uint8Array(env.length + 3);
  withTrailing.set(env);
  withTrailing.set([0xde, 0xad, 0xbe], env.length);
  await assert.rejects(() => decryptEnvelopeWithPassword(withTrailing, pw), /Trailing/);

  // 6. KDF downgrade / header tampering breaks wrapAAD & chunkAAD
  const parsed = parseEnvelopeHeader(env);
  const tamperedHeader = JSON.parse(utf8Decode(parsed.headerBytes));
  tamperedHeader.keySlots[0].kdf.opsLimit = 1;
  const tamperedHdrBytes = utf8Encode(JSON.stringify(tamperedHeader));
  const tamperedEnv = new Uint8Array(12 + tamperedHdrBytes.length + (env.length - parsed.chunksOffset));
  tamperedEnv.set(env.subarray(0, 8), 0);
  new DataView(tamperedEnv.buffer).setUint32(8, tamperedHdrBytes.length, false);
  tamperedEnv.set(tamperedHdrBytes, 12);
  tamperedEnv.set(env.subarray(parsed.chunksOffset), 12 + tamperedHdrBytes.length);
  await assert.rejects(() => decryptEnvelopeWithPassword(tamperedEnv, pw));

  // 7. Reordered chunks fail authentication
  const multi = await encryptEnvelope({
    purpose: "lock-payload",
    scopeId,
    scopeType: "note",
    dek,
    plaintext: new Uint8Array(200).fill(7),
    keySlots: [slot],
    chunkSize: 100,
  });
  const mp = parseEnvelopeHeader(multi);
  const c0Start = mp.chunksOffset;
  const c0Len = 24 + 4 + 100 + 16;
  const c1Start = c0Start + c0Len;
  const c1Len = 24 + 4 + 100 + 16;
  const swapped = new Uint8Array(multi);
  swapped.set(multi.subarray(c1Start, c1Start + c1Len), c0Start);
  swapped.set(multi.subarray(c0Start, c0Start + c0Len), c1Start);
  await assert.rejects(() => decryptEnvelopeWithDek(swapped, dek), /Authentication failed/);

  // 8. Wrong magic
  const badMagic = new Uint8Array(env);
  badMagic[0] ^= 0xff;
  await assert.rejects(() => decryptEnvelopeWithPassword(badMagic, pw), /magic/);
});

test("deterministic 64 MiB / 3 iter test vector matches production decoder", async () => {
  const vecFile = JSON.parse(fs.readFileSync(path.resolve("docs/TEST_VECTORS.json"), "utf8"));
  const v = vecFile.vectors[0];
  const envBytes = fromBase64(v.envelopeBase64);
  assert.equal(await blake2b256Hex(envBytes), v.envelopeBlake2b256Hex);

  const dec = await decryptEnvelopeWithPassword(envBytes, v.password, "lock-payload");
  assert.equal(utf8Decode(dec.plaintext), v.plaintextUtf8);
  assert.equal(await blake2b256Hex(dec.plaintext), v.blake2b256PlaintextHex);

  const fromArmor = unarmorEnvelope(v.armoredMarkdown);
  assert.deepEqual(fromArmor, envBytes);

  // Check wrong password fails on vector too
  await assert.rejects(() => decryptEnvelopeWithPassword(envBytes, "bad password"));

  // Check header leaks no plaintext text/name/hash
  const hdrText = utf8Decode(parseEnvelopeHeader(envBytes).headerBytes);
  assert.equal(hdrText.includes("Test Vector"), false);
  assert.equal(hdrText.includes(v.blake2b256PlaintextHex), false);
});

test("export archive pack/unpack and standalone offline-decrypt.mjs CLI", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astralsync-cli-"));
  try {
    const pw = "offline-recovery-pass";
    const noteText = "# Recovery Test\nOffline decryption works without Obsidian!";
    const scopeId = await randomUuid();
    const dek = await generateDek();
    const slot = await wrapDekWithPassword({
      purpose: "lock-payload",
      scopeId,
      password: pw,
      dek,
      opsLimit: TEST_OPS,
      memLimit: TEST_MEM,
    });
    const noteEnv = await encryptEnvelope({
      purpose: "lock-payload",
      scopeId,
      scopeType: "note",
      dek,
      plaintext: utf8Encode(noteText),
      keySlots: [slot],
    });
    const armoredPath = path.join(tmpDir, "secret.md");
    const outPath = path.join(tmpDir, "secret.out.md");
    fs.writeFileSync(armoredPath, armorEnvelope(noteEnv));

    execFileSync(
      process.execPath,
      ["scripts/offline-decrypt.mjs", armoredPath, outPath, "--password-stdin"],
      { input: `${pw}\n`, stdio: ["pipe", "pipe", "pipe"] },
    );
    assert.equal(fs.readFileSync(outPath, "utf8"), noteText);

    // Wrong password exits non-zero
    assert.throws(() => {
      execFileSync(
        process.execPath,
        ["scripts/offline-decrypt.mjs", armoredPath, outPath, "--password-stdin"],
        { input: "wrong\n", stdio: ["pipe", "pipe", "pipe"] },
      );
    });

    // Remote sync blob with external vault header
    const { vaultHeader, syncDek } = await createSyncVaultHeader(pw, TEST_OPS, TEST_MEM);
    const syncBlob = await encryptEnvelope({
      purpose: "sync-blob",
      scopeId: vaultHeader.scopeId,
      scopeType: "sync",
      dek: syncDek,
      plaintext: utf8Encode("Remote blob body"),
    });
    const vhPath = path.join(tmpDir, "astralsync.vault.json");
    const blobPath = path.join(tmpDir, "abc.asb");
    const blobOutPath = path.join(tmpDir, "abc.dec");
    fs.writeFileSync(vhPath, JSON.stringify(vaultHeader));
    fs.writeFileSync(blobPath, syncBlob);
    execFileSync(
      process.execPath,
      ["scripts/offline-decrypt.mjs", blobPath, blobOutPath, "--vault-header", vhPath, "--password-stdin"],
      { input: `${pw}\n`, stdio: ["pipe", "pipe", "pipe"] },
    );
    assert.equal(fs.readFileSync(blobOutPath, "utf8"), "Remote blob body");

    // Export archive round-trip & CLI extract
    const archive = await createEncryptedExportArchive(
      [
        { logicalPath: "Journal/2026.md", lockState: "unlocked", data: utf8Encode("entry") },
        { logicalPath: "Media/pic.bin", lockState: "unlocked", data: new Uint8Array([9, 8, 7]) },
      ],
      pw,
      TEST_OPS,
      TEST_MEM,
    );
    const extractedInMem = await extractEncryptedExportArchive(archive, pw);
    assert.equal(extractedInMem.files.length, 2);

    const exportPath = path.join(tmpDir, "vault.asexport");
    const extractDir = path.join(tmpDir, "extracted");
    fs.writeFileSync(exportPath, archive);
    execFileSync(
      process.execPath,
      ["scripts/offline-decrypt.mjs", exportPath, "--extract-export", extractDir, "--password-stdin"],
      { input: `${pw}\n`, stdio: ["pipe", "pipe", "pipe"] },
    );
    assert.equal(fs.readFileSync(path.join(extractDir, "Journal/2026.md"), "utf8"), "entry");
    assert.deepEqual(
      new Uint8Array(fs.readFileSync(path.join(extractDir, "Media/pic.bin"))),
      new Uint8Array([9, 8, 7]),
    );

    // Sync vault header unlock sanity
    const unlocked = await unlockSyncVaultHeader(vaultHeader, pw);
    assert.deepEqual(unlocked, syncDek);
    void fromHex;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
