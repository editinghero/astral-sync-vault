import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  BOOT_LOCKOUT_MS,
  LockManager,
  createBootGateHeader,
  detectLockStateFromBytes,
  findEffectiveScope,
  getBootRemainingLockMs,
  recordBootFailure,
  utf8Decode,
  utf8Encode,
  verifyBootGatePassword,
} from "../.test-dist/core.mjs";

const TEST_OPS = 2;
const TEST_MEM = 8 * 1024 * 1024;

test("vault/folder/note lock hierarchy: custom child locks stay locked when parent unlocks", async () => {
  const lm = new LockManager();

  const vaultScope = await lm.createLockScope({
    scopeType: "vault",
    targetPath: "",
    password: "vault-password",
    opsLimit: TEST_OPS,
    memLimit: TEST_MEM,
  });
  const folderScope = await lm.createLockScope({
    scopeType: "folder",
    targetPath: "Journal",
    password: "folder-password",
    opsLimit: TEST_OPS,
    memLimit: TEST_MEM,
  });
  const noteScope = await lm.createLockScope({
    scopeType: "note",
    targetPath: "Journal/Secret.md",
    password: "note-password",
    opsLimit: TEST_OPS,
    memLimit: TEST_MEM,
  });

  // Effective scope resolution
  assert.equal(findEffectiveScope("Public.md", lm.getScopes()).scopeId, vaultScope.scopeId);
  assert.equal(findEffectiveScope("Journal/Daily.md", lm.getScopes()).scopeId, folderScope.scopeId);
  assert.equal(findEffectiveScope("Journal/Secret.md", lm.getScopes()).scopeId, noteScope.scopeId);

  const encVaultFile = await lm.encryptFileBytesForScope("Public.md", utf8Encode("vault text"), vaultScope.scopeId);
  const encFolderFile = await lm.encryptFileBytesForScope("Journal/Daily.md", utf8Encode("folder text"), folderScope.scopeId);
  const encNoteFile = await lm.encryptFileBytesForScope("Journal/Secret.md", utf8Encode("note text"), noteScope.scopeId);

  // Lock everything (simulating app close)
  lm.lockAll();
  assert.equal(lm.hasUnlockedScopes(), false);

  // Unlock ONLY vault
  await lm.unlockScope(vaultScope.scopeId, "vault-password");
  assert.equal(lm.canDecryptFileInMemory("Public.md", encVaultFile), true);
  assert.equal(lm.canDecryptFileInMemory("Journal/Daily.md", encFolderFile), false);
  assert.equal(lm.canDecryptFileInMemory("Journal/Secret.md", encNoteFile), false);
  await assert.rejects(() => lm.decryptFileBytesInMemory("Journal/Daily.md", encFolderFile));

  // Unlock folder: opens Daily.md but NOT Secret.md (own custom lock!)
  await lm.unlockScope(folderScope.scopeId, "folder-password");
  assert.equal(lm.canDecryptFileInMemory("Journal/Daily.md", encFolderFile), true);
  assert.equal(lm.canDecryptFileInMemory("Journal/Secret.md", encNoteFile), false);
  const decDaily = await lm.decryptFileBytesInMemory("Journal/Daily.md", encFolderFile);
  assert.equal(utf8Decode(decDaily.plaintext), "folder text");

  // Unlock note separately
  await lm.unlockScope(noteScope.scopeId, "note-password");
  const decSecret = await lm.decryptFileBytesInMemory("Journal/Secret.md", encNoteFile);
  assert.equal(utf8Decode(decSecret.plaintext), "note text");

  // findLockedBlockingScope blocks locked files/folders until unlocked
  lm.lockAll();
  assert.equal(lm.findLockedBlockingScope("Public.md")?.scopeId, vaultScope.scopeId);
  assert.equal(lm.findLockedBlockingScope("Journal/Daily.md")?.scopeId, folderScope.scopeId);
  assert.equal(lm.findLockedBlockingScope("Journal/NewEntry.md")?.scopeId, folderScope.scopeId);
  assert.equal(lm.findLockedBlockingScope("Journal/Secret.md")?.scopeId, noteScope.scopeId);
  await lm.unlockScope(folderScope.scopeId, "folder-password");
  assert.equal(lm.findLockedBlockingScope("Journal/Daily.md"), null);
  assert.equal(lm.findLockedBlockingScope("Journal/Secret.md")?.scopeId, noteScope.scopeId);
});

test("idle auto-lock, wrong-password delay, and crash recovery marker", async () => {
  let fakeNow = 1000;
  const delays = [];
  const lm = new LockManager({}, {
    previousSessionActiveUnlocked: true,
    nowFn: () => fakeNow,
    sleepFn: async (ms) => {
      delays.push(ms);
    },
  });

  // Crash recovery flagged and starts completely locked
  assert.equal(lm.didRecoverFromCrash(), true);
  assert.equal(lm.hasUnlockedScopes(), false);
  lm.clearCrashRecoveryFlag();
  assert.equal(lm.didRecoverFromCrash(), false);

  const scope = await lm.createLockScope({
    scopeType: "note",
    targetPath: "a.md",
    password: "correct",
    opsLimit: TEST_OPS,
    memLimit: TEST_MEM,
  });

  // Idle timer check: not yet expired at 4 min, expired at 10 min
  fakeNow += 4 * 60_000;
  assert.equal(lm.checkIdleLock(10), false);
  assert.equal(lm.isScopeUnlocked(scope.scopeId), true);
  fakeNow += 6 * 60_000;
  assert.equal(lm.checkIdleLock(10), true);
  assert.equal(lm.isScopeUnlocked(scope.scopeId), false);

  // Wrong-password progressive delays
  await assert.rejects(() => lm.unlockScope(scope.scopeId, "bad1"));
  await assert.rejects(() => lm.unlockScope(scope.scopeId, "bad2"));
  await assert.rejects(() => lm.unlockScope(scope.scopeId, "bad3"));
  assert.deepEqual(delays, [500, 1000]); // 1st attempt: 0ms, 2nd: 500ms, 3rd: 1000ms
  assert.equal(lm.getFailedAttemptCount(scope.scopeId), 3);

  // Correct password resets delay counter
  await lm.unlockScope(scope.scopeId, "correct");
  assert.equal(lm.getFailedAttemptCount(scope.scopeId), 0);
});

test("throwaway vault filesystem lock & offline recovery verification", async () => {
  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "astralsync-vault-"));
  try {
    fs.mkdirSync(path.join(vaultDir, "Journal"), { recursive: true });
    const unlockedPath = path.join(vaultDir, "Public.md");
    const lockedNotePath = path.join(vaultDir, "Journal", "Private.md");
    const attachmentPath = path.join(vaultDir, "Journal", "photo.bin");

    fs.writeFileSync(unlockedPath, "Normal unlocked note stays plaintext on disk.");
    const lm = new LockManager();
    const scope = await lm.createLockScope({
      scopeType: "folder",
      targetPath: "Journal",
      password: "throwaway-folder-pw",
      opsLimit: TEST_OPS,
      memLimit: TEST_MEM,
    });
    const noteSecret = "My very private journal entry 2026-12-30";
    const binSecret = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42, 99]);

    const encNote = await lm.encryptFileBytesForScope("Journal/Private.md", utf8Encode(noteSecret), scope.scopeId);
    const encBin = await lm.encryptFileBytesForScope("Journal/photo.bin", binSecret, scope.scopeId);
    fs.writeFileSync(lockedNotePath, encNote);
    fs.writeFileSync(attachmentPath, encBin);

    // Verify no plaintext left on disk for locked items, while Public.md stays untouched
    assert.equal(fs.readFileSync(unlockedPath, "utf8").includes("stays plaintext"), true);
    assert.equal(fs.readFileSync(lockedNotePath, "utf8").includes("private journal"), false);
    assert.equal(detectLockStateFromBytes("Journal/Private.md", encNote).lockState, "locked");
    assert.equal(detectLockStateFromBytes("Journal/photo.bin", encBin).lockState, "locked");

    // Verify offline recovery of BOTH locked note and binary attachment
    const recNote = path.join(vaultDir, "recovered.md");
    const recBin = path.join(vaultDir, "recovered.bin");
    execFileSync(
      process.execPath,
      ["scripts/offline-decrypt.mjs", lockedNotePath, recNote, "--password-stdin"],
      { input: "throwaway-folder-pw\n", stdio: ["pipe", "pipe", "pipe"] },
    );
    execFileSync(
      process.execPath,
      ["scripts/offline-decrypt.mjs", attachmentPath, recBin, "--password-stdin"],
      { input: "throwaway-folder-pw\n", stdio: ["pipe", "pipe", "pipe"] },
    );
    assert.equal(fs.readFileSync(recNote, "utf8"), noteSecret);
    assert.deepEqual(new Uint8Array(fs.readFileSync(recBin)), binSecret);
  } finally {
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
});

test("master boot gate password verification and 3-try -> 60s lockout cycle", async () => {
  const header = await createBootGateHeader("master-boot-pw", TEST_OPS, TEST_MEM);
  assert.equal(await verifyBootGatePassword(header, "master-boot-pw"), true);
  assert.equal(await verifyBootGatePassword(header, "wrong-pw"), false);

  let st = { failedAttempts: 0, lockoutUntil: 0 };
  const t0 = 1_000_000;

  // 3 wrong tries -> 60s lockout
  let r = recordBootFailure(st, t0);
  assert.equal(r.lockedOut, false);
  assert.equal(r.attemptsLeft, 2);
  st = r.next;

  r = recordBootFailure(st, t0 + 1000);
  assert.equal(r.lockedOut, false);
  assert.equal(r.attemptsLeft, 1);
  st = r.next;

  r = recordBootFailure(st, t0 + 2000);
  assert.equal(r.lockedOut, true);
  assert.equal(r.attemptsLeft, 0);
  assert.equal(r.next.lockoutUntil, t0 + 2000 + BOOT_LOCKOUT_MS);
  st = r.next;
  assert.equal(getBootRemainingLockMs(st, t0 + 30_000), t0 + 2000 + BOOT_LOCKOUT_MS - (t0 + 30_000));

  // After 60s expires -> gets 3 fresh tries -> locks 60s again!
  const afterWait = st.lockoutUntil + 100;
  assert.equal(getBootRemainingLockMs(st, afterWait), 0);
  r = recordBootFailure(st, afterWait);
  assert.equal(r.lockedOut, false);
  assert.equal(r.attemptsLeft, 2);
  st = r.next;
  st = recordBootFailure(st, afterWait + 100).next;
  r = recordBootFailure(st, afterWait + 200);
  assert.equal(r.lockedOut, true);
});
