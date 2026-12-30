import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  DEFAULT_BACKGROUND_AUTO_LOCK_MINUTES,
  LockManager,
  MemorySyncProvider,
  PACK_MAX_BYTES,
  PACK_TARGET_BYTES,
  SMALL_FILE_PACK_THRESHOLD_BYTES,
  SyncEngine,
  buildPack,
  bytesEqual,
  extractFileFromPack,
  getBackgroundLockRemainingMs,
  isBackgroundLockDue,
  normalizeBackgroundAutoLockMinutes,
  parsePackEntries,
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
      idleLockMinutes: 2,
      backgroundAutoLockMinutes: 10,
      lastBackgroundAt: 0,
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

test("default pack constants match 10 KiB threshold and 7-8 MiB block sizes", () => {
  assert.equal(SMALL_FILE_PACK_THRESHOLD_BYTES, 10 * 1024);
  assert.equal(PACK_TARGET_BYTES, 7 * 1024 * 1024);
  assert.equal(PACK_MAX_BYTES, 8 * 1024 * 1024);
  assert.equal(DEFAULT_BACKGROUND_AUTO_LOCK_MINUTES, 10);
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

  // Tampered magic, trailing bytes, wrong offset, wrong size must all fail
  const badMagic = new Uint8Array(packBytes);
  badMagic[0] ^= 0xff;
  assert.throws(() => parsePackEntries(badMagic), /magic/);

  const trailing = new Uint8Array(packBytes.length + 2);
  trailing.set(packBytes);
  assert.throws(() => parsePackEntries(trailing), /Trailing/);

  assert.throws(() => extractFileFromPack(packBytes, "media/a.png", png.length, 999), /offset mismatch/);
  assert.throws(() => extractFileFromPack(packBytes, "media/a.png", png.length + 1), /length mismatch/);
});

test("SyncEngine groups small files into encrypted blocks, encrypts large files separately, reuses clean packs, and supports offline --extract-pack", async () => {
  const remote = new MemorySyncProvider("PackRemote");
  // Use smaller target/max in unit test to exercise multi-block splitting quickly
  const packOpts = {
    packThresholdBytes: 10 * 1024,
    packTargetBytes: 10 * 1024,
    packMaxBytes: 14 * 1024,
  };
  const devA = makeDevice("Phone", "dev-a", remote, packOpts);
  const devB = makeDevice("Laptop", "dev-b", remote, packOpts);

  // 5 small files (~5 KiB each = ~25 KiB total -> splits across multiple blocks!)
  for (let i = 0; i < 5; i++) {
    const buf = new Uint8Array(5 * 1024);
    buf.fill(i + 1);
    buf[0] = 0x89;
    await devA.storage.writeBytes(`small/f${i}.bin`, buf);
  }
  // 1 binary PDF (> 10 KiB -> encrypted individually as its own blob!)
  const bigPdf = new Uint8Array(12 * 1024);
  bigPdf.set([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37], 0);
  for (let i = 8; i < bigPdf.length; i++) bigPdf[i] = (i * 17 + 3) & 0xff;
  await devA.storage.writeBytes("docs/large.pdf", bigPdf);

  await devA.engine.initializeOrUnlockSyncKey("pack-master-pw");
  const p1 = await devA.engine.pushLocal({ manual: true, ignoreCooldown: true });
  assert.equal(p1.pushed, true);
  // Expect 3 small-file blocks (2 + 2 + 1 files) + 1 individual large file = 4 blobs (NOT 6!)
  assert.equal(p1.uploadedBlobCount, 4);

  const m1 = devA.state.baseManifest;
  const pdfEntry = m1.files["docs/large.pdf"];
  assert.equal(pdfEntry.packOffset, undefined);
  for (let i = 0; i < 5; i++) {
    const e = m1.files[`small/f${i}.bin`];
    assert.equal(typeof e.packOffset, "number");
    assert.equal(e.packLength, 5 * 1024);
  }
  const packOfF0 = m1.files["small/f0.bin"].remoteObjectId;
  const packOfF4 = m1.files["small/f4.bin"].remoteObjectId;
  assert.notEqual(packOfF0, packOfF4);

  // Editing 1 large file reuses ALL small-file packs (only 1 blob uploaded!)
  const bigPdf2 = new Uint8Array(bigPdf);
  bigPdf2[10] ^= 0xff;
  await devA.storage.writeBytes("docs/large.pdf", bigPdf2);
  const p2 = await devA.engine.pushLocal({ manual: true, ignoreCooldown: true });
  assert.equal(p2.uploadedBlobCount, 1);
  assert.equal(devA.state.baseManifest.files["small/f0.bin"].remoteObjectId, packOfF0);

  // Editing 1 file in packOfF4 leaves packOfF0 completely untouched (only 1 dirty pack uploaded!)
  const f4New = new Uint8Array(5 * 1024);
  f4New.fill(99);
  await devA.storage.writeBytes("small/f4.bin", f4New);
  const p3 = await devA.engine.pushLocal({ manual: true, ignoreCooldown: true });
  assert.equal(p3.uploadedBlobCount, 1);
  assert.equal(devA.state.baseManifest.files["small/f0.bin"].remoteObjectId, packOfF0);
  assert.notEqual(devA.state.baseManifest.files["small/f4.bin"].remoteObjectId, packOfF4);

  // Device B pulls all files via auto-Drive step -> byte-exact match on every small + large file!
  await devB.engine.initializeOrUnlockSyncKey("pack-master-pw");
  const pullB = await devB.engine.runAutoDrivePullStep();
  assert.equal(pullB.autoApplied.length, 6);
  assert.ok(bytesEqual(await devB.storage.readBytes("docs/large.pdf"), bigPdf2));
  assert.ok(bytesEqual(await devB.storage.readBytes("small/f4.bin"), f4New));
  const f0Expected = new Uint8Array(5 * 1024);
  f0Expected.fill(1);
  f0Expected[0] = 0x89;
  assert.ok(bytesEqual(await devB.storage.readBytes("small/f0.bin"), f0Expected));

  // Verify standalone scripts/offline-decrypt.mjs --extract-pack recovers packed files!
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
    assert.ok(bytesEqual(new Uint8Array(fs.readFileSync(path.join(outDir, "small/f0.bin"))), f0Expected));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("10-minute background auto-lock helper logic", () => {
  const t0 = 1_000_000;
  assert.equal(normalizeBackgroundAutoLockMinutes(undefined), 10);
  assert.equal(normalizeBackgroundAutoLockMinutes(-5), 0);
  assert.equal(normalizeBackgroundAutoLockMinutes(10.9), 10);

  assert.equal(isBackgroundLockDue(0, t0 + 999_999, 10), false);
  assert.equal(isBackgroundLockDue(t0, t0 + 9 * 60_000, 10), false);
  assert.equal(isBackgroundLockDue(t0, t0 + 10 * 60_000, 10), true);
  assert.equal(isBackgroundLockDue(t0, t0 + 25 * 60_000, 0), false);
  assert.equal(getBackgroundLockRemainingMs(t0, t0 + 4 * 60_000, 10), 6 * 60_000);
  assert.equal(getBackgroundLockRemainingMs(t0, t0 + 12 * 60_000, 10), 0);
});
