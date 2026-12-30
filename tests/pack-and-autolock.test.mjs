import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  LockManager,
  MemorySyncProvider,
  PACK_MAX_BYTES,
  PACK_TARGET_BYTES,
  SMALL_FILE_PACK_THRESHOLD_BYTES,
  SyncEngine,
  buildPack,
  bytesEqual,
  extractFileFromPack,
  fromBase64,
  isConfigPath,
  parsePackEntries,
  shouldIgnoreVaultPath,
  toBase64,
  utf8Decode,
  utf8Encode,
} from "../.test-dist/core.mjs";

const TEST_OPS = 2;
const TEST_MEM = 8 * 1024 * 1024;

function makeMemoryStorage() {
  const files = new Map();
  const baseSnaps = new Map();
  let seq = 0;
  return {
    files,
    baseSnaps,
    async listVaultFiles() {
      return Array.from(files.keys()).sort();
    },
    async exists(p) {
      return files.has(p);
    },
    async readBytes(p) {
      const b = files.get(p);
      if (!b) throw new Error(`Missing: ${p}`);
      return new Uint8Array(b);
    },
    async writeBytes(p, data) {
      files.set(p, new Uint8Array(data));
    },
    async deleteFile(p) {
      files.delete(p);
    },
    async backupFile(p, tag, existingBytes) {
      const b = existingBytes ?? files.get(p);
      const bp = `.obsidian/plugins/astralsync/backups/${++seq}-${tag}/${p}`;
      files.set(bp, new Uint8Array(b));
      return bp;
    },
    async saveEncryptedBaseSnapshot(key, bytes) {
      baseSnaps.set(key, new Uint8Array(bytes));
    },
    async readEncryptedBaseSnapshot(key) {
      const b = baseSnaps.get(key);
      return b ? new Uint8Array(b) : null;
    },
  };
}

function makeDevice(name, id, remote, packOpts = {}) {
  const storage = makeMemoryStorage();
  const lockManager = new LockManager();
  const state = {
    settings: {
      device: { deviceId: id, deviceName: name },
      kdf: { opsLimit: TEST_OPS, memLimit: TEST_MEM },
      setupCompleted: true,
      encryptedBackup: true,
      useSamePasswordForLocks: true,
      bootGateHeader: null,
      bootFailedAttempts: 0,
      bootLockoutUntil: 0,
      promptStartupMode: true,
      idleLockMinutes: 0,
      vaultLocked: false,
      primaryProvider: "github",
      secondaryProvider: "none",
      github: {
        authMethod: "pat",
        clientId: "",
        owner: "o",
        repo: "r",
        branch: "main",
        token: "t",
        refreshToken: "",
        tokenExpiresAt: 0,
        connectedUser: "",
        keepLastNCommits: 7,
        cooldownSeconds: 30,
      },
      gdrive: {
        clientId: "",
        clientSecret: "",
        accessToken: "",
        refreshToken: "",
        tokenExpiresAt: 0,
        rootFolderId: "",
        startPageToken: "",
        pollIntervalSeconds: 15,
      },
      lastSyncedRevisionId: null,
      lastPushedRevisionId: null,
      lastSyncedAt: null,
      lastSyncedByDevice: null,
      lastSyncedByDeviceId: null,
      lastRemoteHeadRefSha: null,
      paused: false,
    },
    baseManifest: null,
    pending: {
      queuedConflicts: [],
      pendingLocalChanges: [],
      lastAutoApplied: [],
      lastError: null,
      lastAttemptAt: null,
      rateLimitedUntil: 0,
    },
  };
  const engine = new SyncEngine({
    storage,
    lockManager,
    getSettings: () => state.settings,
    getPending: () => state.pending,
    getBaseManifest: () => state.baseManifest,
    setBaseManifest: (m) => {
      state.baseManifest = m;
    },
    persistState: async () => undefined,
    getConfigDir: () => ".obsidian",
    ...packOpts,
  });
  engine.setProviders(remote, null);
  return { storage, lockManager, state, engine };
}

test("default pack constants pack all files <= 7 MiB into 7-8 MiB encrypted blocks", () => {
  assert.equal(SMALL_FILE_PACK_THRESHOLD_BYTES, 7 * 1024 * 1024);
  assert.equal(PACK_TARGET_BYTES, 7 * 1024 * 1024);
  assert.equal(PACK_MAX_BYTES, 8 * 1024 * 1024);
});

test("chunked base64 fast path matches binary round-trip cleanly", () => {
  const sample = new Uint8Array(100_003);
  for (let i = 0; i < sample.length; i++) sample[i] = (i * 73 + 19) & 0xff;
  const b64 = toBase64(sample);
  const back = fromBase64(b64);
  assert.ok(bytesEqual(back, sample));
  assert.throws(() => fromBase64("AA==AA=="), /Invalid base64/);
  assert.throws(() => fromBase64("A$=="), /Invalid base64/);
});

test("ASPK binary pack round-trip preserves empty, text, and binary files and rejects tampering", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]);
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x80, 0x81, 0x00]);
  const empty = new Uint8Array(0);
  const note = utf8Encode("Hello pack world $E=mc^2$");

  const { packBytes, locations } = buildPack([
    { logicalPath: "media/a.png", data: png },
    { logicalPath: "docs/b.pdf", data: pdf },
    { logicalPath: "notes/empty.md", data: empty },
    { logicalPath: "notes/c.md", data: note },
  ]);

  const entries = parsePackEntries(packBytes);
  assert.equal(entries.length, 4);
  assert.ok(bytesEqual(extractFileFromPack(packBytes, "media/a.png", png.length, locations.get("media/a.png").packOffset), png));
  assert.ok(bytesEqual(extractFileFromPack(packBytes, "docs/b.pdf", pdf.length, locations.get("docs/b.pdf").packOffset), pdf));
  assert.ok(bytesEqual(extractFileFromPack(packBytes, "notes/empty.md", 0, locations.get("notes/empty.md").packOffset), empty));
  assert.equal(utf8Decode(extractFileFromPack(packBytes, "notes/c.md", note.length, locations.get("notes/c.md").packOffset)), "Hello pack world $E=mc^2$");

  const badMagic = new Uint8Array(packBytes);
  badMagic[0] ^= 0xff;
  assert.throws(() => parsePackEntries(badMagic), /magic/);

  const trailing = new Uint8Array(packBytes.length + 2);
  trailing.set(packBytes);
  assert.throws(() => parsePackEntries(trailing), /Trailing/);

  assert.throws(() => extractFileFromPack(packBytes, "media/a.png", png.length, 999), /offset mismatch/);
  assert.throws(() => extractFileFromPack(packBytes, "media/a.png", png.length + 1), /length mismatch/);
});

test("SyncEngine packs medium/small files into encrypted blocks, splits oversized files into segments, skips non-MD base snapshots, reuses clean packs, and extracts offline", async () => {
  const remote = new MemorySyncProvider("PackRemote");
  const packOpts = {
    packThresholdBytes: 10 * 1024,
    packTargetBytes: 10 * 1024,
    packMaxBytes: 14 * 1024,
  };
  const devA = makeDevice("Phone", "dev-a", remote, packOpts);
  const devB = makeDevice("Laptop", "dev-b", remote, packOpts);

  // 5 files (5 KiB each -> packed into 3 blocks: 2 + 2 + 1)
  for (let i = 0; i < 5; i++) {
    const buf = new Uint8Array(5 * 1024);
    buf.fill(i + 1);
    buf[0] = 0x89;
    await devA.storage.writeBytes(`small/f${i}.bin`, buf);
  }
  // 1 markdown note (saved in baseSnaps for 3-way merge)
  await devA.storage.writeBytes("notes/hello.md", utf8Encode("hello markdown"));

  // 1 binary PDF (> packTargetBytes -> split into 3 encrypted segment blocks!)
  const bigPdf = new Uint8Array(25 * 1024);
  bigPdf.set([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37], 0);
  for (let i = 8; i < bigPdf.length; i++) bigPdf[i] = (i * 17 + 3) & 0xff;
  await devA.storage.writeBytes("docs/large.pdf", bigPdf);

  await devA.engine.initializeOrUnlockSyncKey("pack-master-pw");
  const p1 = await devA.engine.pushLocal({ manual: true, ignoreCooldown: true });
  assert.equal(p1.pushed, true);
  // 6 packable files (~25 KiB + 14 B) -> 3 packs + 3 segment blocks for 25 KiB PDF = 6 blobs
  assert.equal(p1.uploadedBlobCount, 6);
  // Only the 1 Markdown note gets a local base snapshot (binary files are skipped!).
  assert.equal(devA.storage.baseSnaps.size, 1);

  const m1 = devA.state.baseManifest;
  const pdfEntry = m1.files["docs/large.pdf"];
  assert.equal(pdfEntry.segments.length, 3);
  assert.equal(pdfEntry.packOffset, undefined);

  const packOfF0 = m1.files["small/f0.bin"].remoteObjectId;
  const packOfF4 = m1.files["small/f4.bin"].remoteObjectId;
  assert.notEqual(packOfF0, packOfF4);

  // Editing 1 large PDF only re-uploads its 3 segments, reusing ALL packs!
  const bigPdf2 = new Uint8Array(bigPdf);
  bigPdf2[10] ^= 0xff;
  await devA.storage.writeBytes("docs/large.pdf", bigPdf2);
  const p2 = await devA.engine.pushLocal({ manual: true, ignoreCooldown: true });
  assert.equal(p2.uploadedBlobCount, 3);
  assert.equal(devA.state.baseManifest.files["small/f0.bin"].remoteObjectId, packOfF0);
  const pdfSegmentsAfterP2 = devA.state.baseManifest.files["docs/large.pdf"].segments;

  // Editing 1 file in packOfF4 leaves packOfF0 and bigPdf segments untouched!
  const f4New = new Uint8Array(5 * 1024);
  f4New.fill(99);
  await devA.storage.writeBytes("small/f4.bin", f4New);
  const p3 = await devA.engine.pushLocal({ manual: true, ignoreCooldown: true });
  assert.equal(p3.uploadedBlobCount, 1);
  assert.equal(devA.state.baseManifest.files["small/f0.bin"].remoteObjectId, packOfF0);
  assert.deepEqual(devA.state.baseManifest.files["docs/large.pdf"].segments, pdfSegmentsAfterP2);

  // Editing 1 file inside packOfF0 (which ALSO contains small/f1.bin!) ONLY uploads
  // the single changed file (small/f0.bin), leaving its unchanged sibling small/f1.bin
  // pointing directly at the original packOfF0 without re-uploading the whole pack!
  const packOfF1Before = devA.state.baseManifest.files["small/f1.bin"].remoteObjectId;
  assert.equal(packOfF1Before, packOfF0);
  const f0New = new Uint8Array(5 * 1024);
  f0New.fill(42);
  await devA.storage.writeBytes("small/f0.bin", f0New);
  const p4 = await devA.engine.pushLocal({ manual: true, ignoreCooldown: true });
  assert.equal(p4.uploadedBlobCount, 1);
  assert.equal(devA.state.baseManifest.files["small/f1.bin"].remoteObjectId, packOfF0);
  const f0DeltaId = devA.state.baseManifest.files["small/f0.bin"].remoteObjectId;
  assert.notEqual(f0DeltaId, packOfF0);
  const latestCommitP4 = remote.commits[remote.commits.length - 1];
  assert.ok(latestCommitP4.tree.get(f0DeltaId).byteLength < 6 * 1024, "Delta upload must contain only the 1 changed 5 KiB file, not the whole pack");

  // Pushing again with 0 changed files uploads 0 blobs and creates no extra commit!
  const commitsBeforeNoop = remote.commits.length;
  const p5 = await devA.engine.pushLocal({ manual: true, ignoreCooldown: true });
  assert.equal(p5.pushed, true);
  assert.equal(p5.uploadedBlobCount, 0);
  assert.equal(remote.commits.length, commitsBeforeNoop);

  // Device B pulls ALL files cleanly (multi-file packs + delta file + segmented PDF + markdown)
  await devB.engine.initializeOrUnlockSyncKey("pack-master-pw");
  const pullB = await devB.engine.runAutoDrivePullStep();
  assert.equal(pullB.autoApplied.length, 7);
  assert.ok(bytesEqual(await devB.storage.readBytes("docs/large.pdf"), bigPdf2));
  assert.ok(bytesEqual(await devB.storage.readBytes("small/f4.bin"), f4New));
  assert.ok(bytesEqual(await devB.storage.readBytes("small/f0.bin"), f0New));
  assert.equal(utf8Decode(await devB.storage.readBytes("notes/hello.md")), "hello markdown");

  const f1Expected = new Uint8Array(5 * 1024);
  f1Expected.fill(2);
  f1Expected[0] = 0x89;
  assert.ok(bytesEqual(await devB.storage.readBytes("small/f1.bin"), f1Expected));

  // Verify standalone scripts/offline-decrypt.mjs --extract-pack recovers packed sibling f1.bin!
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-pack-"));
  try {
    const vhPath = path.join(tmpDir, "astralsync.vault.json");
    const blobPath = path.join(tmpDir, "pack.asb");
    const outDir = path.join(tmpDir, "unpacked");
    fs.writeFileSync(vhPath, JSON.stringify(devA.engine.getSyncVaultHeader()));
    const latestCommit = remote.commits[remote.commits.length - 1];
    fs.writeFileSync(blobPath, latestCommit.tree.get(packOfF0));
    execFileSync(
      process.execPath,
      ["scripts/offline-decrypt.mjs", blobPath, "--extract-pack", outDir, "--vault-header", vhPath, "--password-stdin"],
      { input: "pack-master-pw\n", stdio: ["pipe", "pipe", "pipe"] },
    );
    assert.ok(bytesEqual(new Uint8Array(fs.readFileSync(path.join(outDir, "small/f1.bin"))), f1Expected));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("safe config backup exclusions and full / config-only restore with configDir remapping", async () => {
  // Safe config files are included ONLY when includeConfigDir=true
  assert.equal(shouldIgnoreVaultPath(".obsidian/app.json", ".obsidian", false), true);
  assert.equal(shouldIgnoreVaultPath(".obsidian/app.json", ".obsidian", true), false);
  assert.equal(shouldIgnoreVaultPath(".obsidian/themes/Dark/theme.css", ".obsidian", true), false);
  assert.equal(shouldIgnoreVaultPath(".obsidian/plugins/other/main.js", ".obsidian", true), false);
  assert.equal(isConfigPath(".obsidian/app.json", ".obsidian"), true);
  assert.equal(isConfigPath("Journal/2026.md", ".obsidian"), false);

  // AstralSync secrets, workspace layouts, vault-path registry, caches, logs, and path traversals are ALWAYS ignored
  for (const bad of [
    ".obsidian/plugins/astralsync/data.json",
    ".obsidian/plugins/astralsync/main.js",
    ".obsidian/workspace.json",
    ".obsidian/workspace-mobile.json",
    ".obsidian/obsidian.json",
    ".obsidian/cache/foo",
    ".obsidian/plugins/other/node_modules/x.js",
    ".obsidian/debug.log",
    ".obsidian/tmp.tmp",
    ".DS_Store",
    "C:/Users/me/vault/note.md",
    "../escape.md",
  ]) {
    assert.equal(shouldIgnoreVaultPath(bad, ".obsidian", true), true, `Expected ignored: ${bad}`);
  }

  // Device A pushes notes + settings/themes/plugins from custom configDir ".obsidian-src"
  const remote = new MemorySyncProvider("ConfigRemote");
  const devA = makeDevice("PC", "dev-a", remote);
  devA.state.settings.syncVaultConfig = true;
  const origGetCfgA = devA.engine.getConfigDir;
  void origGetCfgA;
  const stA = devA.storage;
  const lmA = devA.lockManager;
  const engA = new SyncEngine({
    storage: stA,
    lockManager: lmA,
    getSettings: () => devA.state.settings,
    getPending: () => devA.state.pending,
    getBaseManifest: () => devA.state.baseManifest,
    setBaseManifest: (m) => {
      devA.state.baseManifest = m;
    },
    persistState: async () => undefined,
    getConfigDir: () => ".obsidian-src",
  });
  engA.setProviders(remote, null);
  await stA.writeBytes("Journal/2026.md", utf8Encode("entry 1"));
  await stA.writeBytes(".obsidian-src/app.json", utf8Encode('{"vimMode":true}'));
  await stA.writeBytes(".obsidian-src/themes/MyTheme/theme.css", utf8Encode("body{}"));
  await stA.writeBytes(".obsidian-src/plugins/other/main.js", utf8Encode("//plugin"));
  await stA.writeBytes(".obsidian-src/plugins/astralsync/data.json", utf8Encode('{"secret":"nope"}'));
  await stA.writeBytes(".obsidian-src/workspace.json", utf8Encode('{"lastOpenFiles":[]}'));
  await stA.writeBytes(".obsidian-src/obsidian.json", utf8Encode('{"vaults":{}}'));

  await engA.initializeOrUnlockSyncKey("cfg-pw");
  await engA.pushLocal({ manual: true, ignoreCooldown: true });
  assert.equal(".obsidian-src/plugins/astralsync/data.json" in devA.state.baseManifest.files, false);
  assert.equal(".obsidian-src/workspace.json" in devA.state.baseManifest.files, false);
  assert.equal(".obsidian-src/obsidian.json" in devA.state.baseManifest.files, false);
  assert.equal(".obsidian-src/app.json" in devA.state.baseManifest.files, true);

  // Device B (using default ".obsidian") restores CONFIG ONLY -> leaves local notes untouched and remaps configDir!
  const devB = makeDevice("Phone", "dev-b", remote);
  await devB.storage.writeBytes("Local/KeepMe.md", utf8Encode("stay"));
  await devB.engine.initializeOrUnlockSyncKey("cfg-pw");
  const cfgOnly = await devB.engine.restoreRemoteVault(undefined, { configOnly: true });
  assert.equal(cfgOnly.restoredCount, 3);
  assert.equal(cfgOnly.configRestored, true);
  assert.equal(await devB.storage.exists("Journal/2026.md"), false);
  assert.equal(utf8Decode(await devB.storage.readBytes("Local/KeepMe.md")), "stay");
  assert.equal(utf8Decode(await devB.storage.readBytes(".obsidian/app.json")), '{"vimMode":true}');
  assert.equal(utf8Decode(await devB.storage.readBytes(".obsidian/themes/MyTheme/theme.css")), "body{}");
  assert.equal(utf8Decode(await devB.storage.readBytes(".obsidian/plugins/other/main.js")), "//plugin");
  assert.equal(await devB.storage.exists(".obsidian/plugins/astralsync/data.json"), false);
  assert.equal(await devB.storage.exists(".obsidian/workspace.json"), false);

  // Device C restores FULL vault -> gets both notes and remapped config!
  const devC = makeDevice("BackupPC", "dev-c", remote);
  await devC.engine.initializeOrUnlockSyncKey("cfg-pw");
  const full = await devC.engine.restoreRemoteVault();
  assert.equal(full.restoredCount, 4);
  assert.equal(utf8Decode(await devC.storage.readBytes("Journal/2026.md")), "entry 1");
  assert.equal(utf8Decode(await devC.storage.readBytes(".obsidian/app.json")), '{"vimMode":true}');
});
