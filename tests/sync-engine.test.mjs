import test from "node:test";
import assert from "node:assert/strict";

import {
  GitHubSyncProvider,
  GoogleDriveSyncProvider,
  GOOGLE_DRIVE_FILE_SCOPE,
  LeaseConflictError,
  LockManager,
  MemorySyncProvider,
  RateLimitError,
  SyncEngine,
  buildGoogleOAuthUrl,
  pollGitHubDeviceToken,
  startGitHubDeviceFlow,
  utf8Decode,
  utf8Encode,
} from "../.test-dist/core.mjs";

const TEST_OPS = 2;
const TEST_MEM = 8 * 1024 * 1024;

class FakeVaultStorage {
  constructor() {
    this.files = new Map();
    this.backups = new Map();
    this.baseSnapshots = new Map();
  }
  async listVaultFiles() {
    return Array.from(this.files.keys()).sort();
  }
  async exists(p) {
    return this.files.has(p);
  }
  async readBytes(p) {
    const b = this.files.get(p);
    if (!b) throw new Error(`Missing ${p}`);
    return new Uint8Array(b);
  }
  async writeBytes(p, data) {
    this.files.set(p, new Uint8Array(data));
  }
  async deleteFile(p) {
    this.files.delete(p);
  }
  async backupFile(p, tag) {
    const bp = `.obsidian/plugins/astralsync/backups/${tag}/${p}`;
    this.backups.set(bp, new Uint8Array(this.files.get(p)));
    return bp;
  }
  async saveEncryptedBaseSnapshot(key, bytes) {
    this.baseSnapshots.set(key, new Uint8Array(bytes));
  }
  async readEncryptedBaseSnapshot(key) {
    const b = this.baseSnapshots.get(key);
    return b ? new Uint8Array(b) : null;
  }
}

function makeDevice(name, id, remote, secondary = null, opts = {}) {
  const storage = new FakeVaultStorage();
  const lockManager = new LockManager();
  const state = {
    settings: {
      device: { deviceId: id, deviceName: name },
      kdf: { opsLimit: TEST_OPS, memLimit: TEST_MEM },
      promptStartupMode: true,
      idleLockMinutes: 10,
      useExperimentalNormalEditorBridge: false,
      primaryProvider: "github",
      secondaryProvider: secondary ? "gdrive" : "none",
      github: { authMethod: "pat", clientId: "", owner: "o", repo: "r", branch: "main", token: "t", refreshToken: "", tokenExpiresAt: 0, connectedUser: "", keepLastNCommits: 7, cooldownSeconds: 30 },
      gdrive: { clientId: "", clientSecret: "", accessToken: "", refreshToken: "", tokenExpiresAt: 0, rootFolderId: "", startPageToken: "", pollIntervalSeconds: 15 },
      lastSyncedRevisionId: null,
      lastPushedRevisionId: null,
      lastSyncedAt: null,
      lastSyncedByDevice: null,
      lastSyncedByDeviceId: null,
      lastRemoteHeadRefSha: null,
      paused: false,
    },
    baseManifest: null,
    pending: { queuedConflicts: [], pendingLocalChanges: [], lastAutoApplied: [], lastError: null, lastAttemptAt: null, rateLimitedUntil: 0 },
  };
  const engine = new SyncEngine({
    storage,
    lockManager,
    getSettings: () => state.settings,
    getPending: () => state.pending,
    getBaseManifest: () => state.baseManifest,
    setBaseManifest: (m) => { state.baseManifest = m; },
    persistState: async () => undefined,
    getConfigDir: () => ".obsidian",
    nowFn: opts.nowFn,
  });
  engine.setProviders(remote, secondary);
  return { storage, lockManager, state, engine };
}

test("two-device encrypted sync: double encryption, zero plaintext leak, same-device check, secondary backup", async () => {
  const primary = new MemorySyncProvider("Primary");
  const secondary = new MemorySyncProvider("Secondary");

  const devA = makeDevice("Laptop", "dev-a", primary, secondary);
  const devB = makeDevice("Phone", "dev-b", primary, null);

  await devA.storage.writeBytes("Public/Hello.md", utf8Encode("TOPSECRET_UNLOCKED_BODY"));
  const lockScope = await devA.lockManager.createLockScope({
    scopeType: "note",
    targetPath: "Private/Diary.md",
    password: "diary-item-password",
    opsLimit: TEST_OPS,
    memLimit: TEST_MEM,
  });
  const lockedDiskBytes = await devA.lockManager.encryptFileBytesForScope(
    "Private/Diary.md",
    utf8Encode("TOPSECRET_LOCKED_DIARY"),
    lockScope.scopeId,
  );
  await devA.storage.writeBytes("Private/Diary.md", lockedDiskBytes);

  // Lock item BEFORE syncing to prove locked files need NO unlocking to sync!
  devA.lockManager.lockAll();
  await devA.engine.initializeOrUnlockSyncKey("shared-sync-pw");
  const pushA = await devA.engine.pushLocal({ manual: true });
  assert.equal(pushA.pushed, true);
  // Both files are <= 10 KiB so they pack together into 1 encrypted block!
  assert.equal(pushA.uploadedBlobCount, 1);
  assert.equal(pushA.secondaryBackedUp, true);

  // Audit EVERY remote path & blob for plaintext leakage!
  const latestCommit = primary.commits[primary.commits.length - 1];
  for (const [remotePath, blob] of latestCommit.tree.entries()) {
    assert.equal(remotePath.includes("Hello"), false);
    assert.equal(remotePath.includes("Diary"), false);
    assert.equal(remotePath.includes("Private"), false);
    const asText = Buffer.from(blob).toString("latin1");
    assert.equal(asText.includes("TOPSECRET_UNLOCKED_BODY"), false);
    assert.equal(asText.includes("TOPSECRET_LOCKED_DIARY"), false);
    assert.equal(asText.includes("shared-sync-pw"), false);
    assert.equal(asText.includes("diary-item-password"), false);
  }
  // Secondary one-way backup received identical encrypted snapshot
  assert.equal(secondary.commits.length, 1);

  // Same device + matching revision -> NO remote difference, unsynced local edit still shows pending
  await devA.storage.writeBytes("Public/LocalOnly.md", utf8Encode("draft"));
  const checkSame = await devA.engine.checkRemote();
  assert.equal(checkSame.revisionCheck.kind, "same-device-match");
  assert.equal(checkSame.diffRows.length, 0);
  assert.equal(devA.state.pending.pendingLocalChanges.length, 1);

  // Device B pulls -> sees Laptop revision & diffs, applies unlocked & locked files
  await devB.engine.initializeOrUnlockSyncKey("shared-sync-pw");
  const checkB = await devB.engine.checkRemote();
  assert.equal(checkB.revisionCheck.kind, "other-device-or-unknown");
  assert.ok(checkB.revisionCheck.message.includes("Last synced by Laptop"));
  assert.equal(checkB.diffRows.length, 2);

  for (const row of checkB.diffRows) {
    const res = await devB.engine.resolveDiffRow({
      row,
      action: "use-remote",
      remoteManifest: checkB.remoteManifest,
    });
    assert.equal(res.applied, true);
  }
  assert.equal(utf8Decode(await devB.storage.readBytes("Public/Hello.md")), "TOPSECRET_UNLOCKED_BODY");

  // Locked file stays encrypted on Device B until unlocked with item password!
  const bLockedRaw = await devB.storage.readBytes("Private/Diary.md");
  assert.equal(utf8Decode(bLockedRaw).includes("TOPSECRET_LOCKED_DIARY"), false);
  const decB = await devB.lockManager.unlockEnvelopeWithPassword("Private/Diary.md", bLockedRaw, "diary-item-password");
  assert.equal(utf8Decode(decB.plaintext), "TOPSECRET_LOCKED_DIARY");

  // Swap primary and secondary safely
  await devA.engine.swapPrimaryAndSecondary();
  assert.equal(devA.engine.getPrimaryProvider(), secondary);
  assert.equal(devA.engine.getSecondaryProvider(), primary);

  // Read-only mode blocks network and writes
  devB.engine.setStartupMode("read-only");
  await assert.rejects(() => devB.engine.checkRemote(), /Read-only mode/);
  await assert.rejects(() => devB.engine.pushLocal({ manual: true }), /Read-only mode/);
});

test("locked & unlocked 3-way merge, overlap keep-both, auto-apply Drive, and unreviewed push guard", async () => {
  const remote = new MemorySyncProvider("Shared");
  const devA = makeDevice("Laptop", "dev-a", remote);
  const devB = makeDevice("Phone", "dev-b", remote);

  await devA.storage.writeBytes("Journal/Shared.md", utf8Encode("L1\nL2\nL3\nL4"));
  const scope = await devA.lockManager.createLockScope({
    scopeType: "note",
    targetPath: "Journal/Locked.md",
    password: "lpw",
    opsLimit: TEST_OPS,
    memLimit: TEST_MEM,
  });
  await devA.storage.writeBytes(
    "Journal/Locked.md",
    await devA.lockManager.encryptFileBytesForScope("Journal/Locked.md", utf8Encode("A1\nA2\nA3\nA4"), scope.scopeId),
  );

  await devA.engine.initializeOrUnlockSyncKey("syncpw");
  await devA.engine.pushLocal({ manual: true });

  // Device B pulls initial snapshot via auto-apply (Drive mode)
  await devB.engine.initializeOrUnlockSyncKey("syncpw");
  const auto1 = await devB.engine.runAutoDrivePullStep();
  assert.equal(auto1.autoApplied.length, 2);
  assert.equal(auto1.queuedConflicts.length, 0);

  // Edit non-overlapping lines on BOTH devices (for both unlocked & locked!)
  await devA.storage.writeBytes("Journal/Shared.md", utf8Encode("L1-A\nL2\nL3\nL4"));
  await devA.storage.writeBytes(
    "Journal/Locked.md",
    await devA.lockManager.encryptFileBytesForScope("Journal/Locked.md", utf8Encode("A1-A\nA2\nA3\nA4"), scope.scopeId),
  );
  await devA.engine.pushLocal({ manual: true });

  await devB.storage.writeBytes("Journal/Shared.md", utf8Encode("L1\nL2\nL3\nL4-B"));
  const bLockedRaw = await devB.storage.readBytes("Journal/Locked.md");
  await devB.lockManager.unlockEnvelopeWithPassword("Journal/Locked.md", bLockedRaw, "lpw");
  await devB.storage.writeBytes(
    "Journal/Locked.md",
    await devB.lockManager.encryptFileBytesForScope("Journal/Locked.md", utf8Encode("A1\nA2\nA3\nA4-B"), scope.scopeId),
  );

  // Unreviewed push from Device B MUST be blocked!
  await assert.rejects(() => devB.engine.pushLocal({ manual: true }), LeaseConflictError);

  // Auto-Drive step queues BOTH conflicts without overwriting local files!
  const auto2 = await devB.engine.runAutoDrivePullStep();
  assert.equal(auto2.autoApplied.length, 0);
  assert.equal(auto2.queuedConflicts.length, 2);
  assert.equal(utf8Decode(await devB.storage.readBytes("Journal/Shared.md")), "L1\nL2\nL3\nL4-B");

  // Merge unlocked note cleanly in memory
  const checkB = await devB.engine.checkRemote();
  const sharedRow = checkB.diffRows.find((r) => r.logicalPath === "Journal/Shared.md");
  const mergeShared = await devB.engine.resolveDiffRow({
    row: sharedRow,
    action: "merge",
    remoteManifest: checkB.remoteManifest,
  });
  assert.equal(mergeShared.applied, true);
  assert.equal(utf8Decode(await devB.storage.readBytes("Journal/Shared.md")), "L1-A\nL2\nL3\nL4-B");

  // Locked conflict: while locked, merge refuses & leaves both untouched
  const lockedRow = checkB.diffRows.find((r) => r.logicalPath === "Journal/Locked.md");
  devB.lockManager.lockAll();
  const refused = await devB.engine.resolveDiffRow({
    row: lockedRow,
    action: "merge",
    remoteManifest: checkB.remoteManifest,
  });
  assert.equal(refused.needsUnlock, true);
  assert.equal(refused.applied, false);

  // Unlock -> merge locked note in memory and re-encrypt!
  await devB.lockManager.unlockScope(scope.scopeId, "lpw");
  const mergedLocked = await devB.engine.resolveDiffRow({
    row: lockedRow,
    action: "merge",
    remoteManifest: checkB.remoteManifest,
  });
  assert.equal(mergedLocked.applied, true);
  const finalLockedDec = await devB.lockManager.decryptFileBytesInMemory(
    "Journal/Locked.md",
    await devB.storage.readBytes("Journal/Locked.md"),
  );
  assert.equal(utf8Decode(finalLockedDec.plaintext), "A1-A\nA2\nA3\nA4-B");
  assert.ok(devB.storage.backups.size >= 2);
});

test("network failure preserves local state and baseManifest; GitHub cooldown, rate limits, and lease-checked trim", async () => {
  const remote = new MemorySyncProvider("Flaky");
  let now = 100_000;
  const dev = makeDevice("PC", "dev-pc", remote, null, { nowFn: () => now });
  await dev.storage.writeBytes("n.md", utf8Encode("v1"));
  await dev.engine.initializeOrUnlockSyncKey("pw");
  const first = await dev.engine.pushLocal({ manual: true });
  assert.equal(first.pushed, true);

  // Simulate commit interruption
  await dev.storage.writeBytes("n.md", utf8Encode("v2"));
  remote.failNextCommitWith = new Error("Connection reset");
  await assert.rejects(() => dev.engine.pushLocal({ manual: true, ignoreCooldown: true }), /Connection reset/);
  assert.equal(dev.state.settings.lastPushedRevisionId, first.revisionId); // NOT advanced!
  assert.equal(utf8Decode(await dev.storage.readBytes("n.md")), "v2"); // local untouched!

  // GitHub adapter cooldown + rate-limit + GraphQL beforeOid lease trim
  const calls = [];
  let failRateLimit = false;
  let graphqlLeaseFail = false;
  const mockHttp = async (req) => {
    calls.push(req);
    if (failRateLimit) {
      return {
        status: 429,
        headers: { "Retry-After": "12", "X-RateLimit-Remaining": "0" },
        text: "rate limited",
        arrayBuffer: new ArrayBuffer(0),
      };
    }
    if (req.url.endsWith("/git/ref/heads/main")) {
      return { status: 200, headers: {}, text: JSON.stringify({ object: { sha: "sha-head-4" } }), arrayBuffer: new ArrayBuffer(0) };
    }
    if (req.url.includes("/commits?sha=sha-head-4")) {
      return {
        status: 200,
        headers: {},
        text: JSON.stringify([
          { sha: "sha-head-4", commit: { tree: { sha: "t4" }, message: "m4" } },
          { sha: "sha-3", commit: { tree: { sha: "t3" }, message: "m3" } },
          { sha: "sha-2", commit: { tree: { sha: "t2" }, message: "m2" } },
          { sha: "sha-1", commit: { tree: { sha: "t1" }, message: "m1" } },
        ]),
        arrayBuffer: new ArrayBuffer(0),
      };
    }
    if (req.method === "GET" && req.url.endsWith("/repos/u/r")) {
      return { status: 200, headers: {}, text: JSON.stringify({ node_id: "R_123" }), arrayBuffer: new ArrayBuffer(0) };
    }
    if (req.url.endsWith("/git/commits") && req.method === "POST") {
      return { status: 201, headers: {}, text: JSON.stringify({ sha: "new-rebuilt-sha" }), arrayBuffer: new ArrayBuffer(0) };
    }
    if (req.url.endsWith("/graphql")) {
      const body = JSON.parse(req.body);
      assert.equal(body.variables.input.refUpdates[0].beforeOid, "sha-head-4");
      return {
        status: 200,
        headers: {},
        text: JSON.stringify(
          graphqlLeaseFail ? { errors: [{ message: "beforeOid mismatch" }] } : { data: { updateRefs: { clientMutationId: null } } },
        ),
        arrayBuffer: new ArrayBuffer(0),
      };
    }
    return { status: 404, headers: {}, text: "{}", arrayBuffer: new ArrayBuffer(0) };
  };

  const gh = new GitHubSyncProvider(
    () => ({ authMethod: "pat", clientId: "", owner: "u", repo: "r", branch: "main", token: "tok", refreshToken: "", tokenExpiresAt: 0, connectedUser: "", keepLastNCommits: 2, cooldownSeconds: 30 }),
    mockHttp,
    () => now,
  );

  // 0 disables trimming (keep all commits forever)
  const noTrim = await gh.trimHistory(0);
  assert.equal(noTrim.trimmed, false);

  // Successful lease-checked trim
  const trimOk = await gh.trimHistory(2, true);
  assert.equal(trimOk.trimmed, true);
  assert.equal(trimOk.keptCommits, 2);
  assert.ok(trimOk.reason.includes("NOT secure erasure"));

  // Concurrent move rejected by beforeOid
  graphqlLeaseFail = true;
  await assert.rejects(() => gh.trimHistory(2, true), LeaseConflictError);

  // Rate-limit header obeyed
  failRateLimit = true;
  await assert.rejects(() => gh.getRemoteHead(), RateLimitError);
  assert.ok(gh.getRateLimitedUntil() >= now + 12_000);

  // Google Drive adapter: drive.file scope + changes.list pagination + 503 backoff
  const authUrl = buildGoogleOAuthUrl({
    clientId: "cid",
    redirectUri: "http://127.0.0.1:53682/callback",
    codeChallenge: "cc",
    state: "st",
  });
  assert.ok(authUrl.includes(encodeURIComponent(GOOGLE_DRIVE_FILE_SCOPE)));

  const gdriveSettings = {
    clientId: "cid",
    clientSecret: "",
    accessToken: "atk",
    refreshToken: "rtk",
    tokenExpiresAt: now + 3600_000,
    rootFolderId: "root-id",
    startPageToken: "",
    pollIntervalSeconds: 15,
  };
  let driveMode = "changes";
  const gd = new GoogleDriveSyncProvider(
    () => gdriveSettings,
    async () => undefined,
    async (req) => {
      if (driveMode === "503") {
        return { status: 503, headers: {}, text: "unavailable", arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.includes("/changes/startPageToken")) {
        return { status: 200, headers: {}, text: JSON.stringify({ startPageToken: "tok-1" }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.includes("pageToken=tok-1")) {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            nextPageToken: "tok-2",
            changes: [{ fileId: "f1", removed: false, file: { id: "f1", name: "obj_a.asb" } }],
          }),
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          newStartPageToken: "tok-3",
          changes: [{ fileId: "f2", removed: true }],
        }),
        arrayBuffer: new ArrayBuffer(0),
      };
    },
    () => now,
  );
  const c0 = await gd.getChanges();
  assert.equal(c0.newStartPageToken, "tok-1");
  const c1 = await gd.getChanges();
  assert.equal(c1.newStartPageToken, "tok-3");
  assert.equal(c1.changedFiles.length, 2);
  driveMode = "503";
  await assert.rejects(() => gd.getChanges(), RateLimitError);
});

test("overlapping 3-way merge keeps both copies, destructive remote actions require confirmation, and GitHub 30s cooldown is enforced", async () => {
  const remote = new MemorySyncProvider("ConflictRemote");
  const devA = makeDevice("Laptop", "dev-a", remote);
  const devB = makeDevice("Phone", "dev-b", remote);

  await devA.storage.writeBytes("note.md", utf8Encode("line1\nBASE\nline3"));
  await devA.storage.writeBytes("keep.md", utf8Encode("will be deleted remotely"));
  await devA.engine.initializeOrUnlockSyncKey("pw");
  await devA.engine.pushLocal({ manual: true });

  await devB.engine.initializeOrUnlockSyncKey("pw");
  await devB.engine.runAutoDrivePullStep();

  // Conflicting same-line edit + remote deletion
  await devA.storage.writeBytes("note.md", utf8Encode("line1\nFROM_LAPTOP\nline3"));
  await devA.storage.deleteFile("keep.md");
  await devA.engine.pushLocal({ manual: true });

  await devB.storage.writeBytes("note.md", utf8Encode("line1\nFROM_PHONE\nline3"));
  const checkB = await devB.engine.checkRemote();
  const noteRow = checkB.diffRows.find((r) => r.logicalPath === "note.md");
  const delRow = checkB.diffRows.find((r) => r.logicalPath === "keep.md");

  // Overlapping merge MUST keep both copies and preserve local file
  const mergeRes = await devB.engine.resolveDiffRow({
    row: noteRow,
    action: "merge",
    remoteManifest: checkB.remoteManifest,
  });
  assert.equal(mergeRes.applied, false);
  assert.equal(mergeRes.hadMergeConflict, true);
  assert.ok(mergeRes.conflictCopyPath);
  assert.equal(utf8Decode(await devB.storage.readBytes("note.md")), "line1\nFROM_PHONE\nline3");
  assert.equal(utf8Decode(await devB.storage.readBytes(mergeRes.conflictCopyPath)), "line1\nFROM_LAPTOP\nline3");

  // Remote deletion MUST require explicit confirmation before deleting
  const delBlocked = await devB.engine.resolveDiffRow({
    row: delRow,
    action: "use-remote",
    remoteManifest: checkB.remoteManifest,
    confirmedDestructive: false,
  });
  assert.equal(delBlocked.applied, false);
  assert.equal(delBlocked.needsConfirmation, true);
  assert.equal(await devB.storage.exists("keep.md"), true);

  const delConfirmed = await devB.engine.resolveDiffRow({
    row: delRow,
    action: "use-remote",
    remoteManifest: checkB.remoteManifest,
    confirmedDestructive: true,
  });
  assert.equal(delConfirmed.applied, true);
  assert.equal(await devB.storage.exists("keep.md"), false);
  assert.ok(delConfirmed.backupPath);

  // GitHub 30-second cooldown enforced in SyncEngine
  let clock = 500_000;
  const blobs = new Map();
  let headSha = null;
  let headTree = {};
  let cseq = 0;
  const ghMock = new GitHubSyncProvider(
    () => ({ authMethod: "pat", clientId: "", owner: "u", repo: "r", branch: "main", token: "tok", refreshToken: "", tokenExpiresAt: 0, connectedUser: "", keepLastNCommits: 0, cooldownSeconds: 30 }),
    async (req) => {
      if (req.url.endsWith("/git/ref/heads/main") && req.method === "GET") {
        if (!headSha) return { status: 404, headers: {}, text: "{}", arrayBuffer: new ArrayBuffer(0) };
        return { status: 200, headers: {}, text: JSON.stringify({ object: { sha: headSha } }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.includes("/contents/") && req.method === "PUT") {
        // Bootstrap empty repo via Contents API without `branch` (avoids 404/409 on empty repos!)
        const m = req.url.match(/\/contents\/([^?]+)/);
        const p = decodeURIComponent(m[1]);
        const body = JSON.parse(req.body);
        assert.equal(body.branch, undefined);
        const bsha = `b${++cseq}`;
        blobs.set(bsha, body.content);
        headTree[p] = bsha;
        headSha = `c${++cseq}`;
        return { status: 201, headers: {}, text: JSON.stringify({ commit: { sha: headSha } }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.includes("/contents/")) {
        const m = req.url.match(/\/contents\/([^?]+)/);
        const p = decodeURIComponent(m[1]);
        const sha = headTree[p];
        if (!sha) return { status: 404, headers: {}, text: "{}", arrayBuffer: new ArrayBuffer(0) };
        return { status: 200, headers: {}, text: JSON.stringify({ content: blobs.get(sha), encoding: "base64", sha }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.endsWith("/git/blobs") && req.method === "POST") {
        if (!headSha) {
          // Real GitHub rejects /git/blobs on an empty repo!
          return { status: 409, headers: {}, text: "Git Repository is empty.", arrayBuffer: new ArrayBuffer(0) };
        }
        const body = JSON.parse(req.body);
        const sha = `b${++cseq}`;
        blobs.set(sha, body.content);
        return { status: 201, headers: {}, text: JSON.stringify({ sha }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.includes("/git/commits/") && req.method === "GET") {
        return { status: 200, headers: {}, text: JSON.stringify({ tree: { sha: "tree-x" } }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.endsWith("/git/trees") && req.method === "POST") {
        const body = JSON.parse(req.body);
        for (const e of body.tree) headTree[e.path] = e.sha;
        return { status: 201, headers: {}, text: JSON.stringify({ sha: `t${++cseq}` }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.endsWith("/git/commits") && req.method === "POST") {
        headSha = `c${++cseq}`;
        return { status: 201, headers: {}, text: JSON.stringify({ sha: headSha }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.endsWith("/git/refs") || req.url.includes("/git/refs/heads/main")) {
        return { status: 200, headers: {}, text: JSON.stringify({ object: { sha: headSha } }), arrayBuffer: new ArrayBuffer(0) };
      }
      return { status: 404, headers: {}, text: "{}", arrayBuffer: new ArrayBuffer(0) };
    },
    () => clock,
  );

  const ghDev = makeDevice("GHPC", "dev-gh", ghMock, null, { nowFn: () => clock });
  await ghDev.storage.writeBytes("a.md", utf8Encode("hello gh"));
  await ghDev.engine.initializeOrUnlockSyncKey("ghpw");
  const p1 = await ghDev.engine.pushLocal({ manual: true });
  assert.equal(p1.pushed, true);

  // Immediately trying again (<30s) MUST be blocked by cooldown
  clock += 10_000;
  const p2 = await ghDev.engine.pushLocal({ manual: true });
  assert.equal(p2.pushed, false);
  assert.ok(p2.reason.includes("cooldown"));

  // After 30s elapsed, push succeeds and reports progress to 100%
  clock += 25_000;
  const pcts = [];
  const p3 = await ghDev.engine.pushLocal({
    manual: true,
    onProgress: (pct, step) => pcts.push({ pct, step }),
  });
  assert.equal(p3.pushed, true);
  assert.ok(pcts.length >= 3);
  assert.equal(pcts[pcts.length - 1].pct, 100);
});

test("GitHub App Device Flow login, rotating refresh token, and testConnection", async () => {
  let pollStep = 0;
  let seenAuthHeader = "";
  let savedCount = 0;
  let now = 1_000_000;

  const http = async (req) => {
    if (req.url === "https://github.com/login/device/code") {
      assert.ok(String(req.body).includes("client_id=Iv23test"));
      assert.equal(String(req.body).includes("scope="), false); // never classic repo scope!
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          device_code: "dev-code-1",
          user_code: "ABCD-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        arrayBuffer: new ArrayBuffer(0),
      };
    }
    if (req.url === "https://github.com/login/oauth/access_token") {
      const bodyStr = String(req.body);
      if (bodyStr.includes("grant_type=refresh_token")) {
        assert.ok(bodyStr.includes("refresh_token=ghr_old"));
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            access_token: "ghu_refreshed",
            refresh_token: "ghr_rotated_new",
            expires_in: 28800,
          }),
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      pollStep++;
      if (pollStep === 1) {
        return { status: 200, headers: {}, text: JSON.stringify({ error: "authorization_pending" }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (pollStep === 2) {
        return { status: 200, headers: {}, text: JSON.stringify({ error: "slow_down", interval: 10 }), arrayBuffer: new ArrayBuffer(0) };
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          access_token: "ghu_initial",
          refresh_token: "ghr_old",
          expires_in: 10,
        }),
        arrayBuffer: new ArrayBuffer(0),
      };
    }
    if (req.url === "https://api.github.com/user") {
      seenAuthHeader = req.headers.Authorization;
      return { status: 200, headers: {}, text: JSON.stringify({ login: "octocat" }), arrayBuffer: new ArrayBuffer(0) };
    }
    if (req.url === "https://api.github.com/repos/octocat/journal-sync") {
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ full_name: "octocat/journal-sync", private: true, permissions: { push: true } }),
        arrayBuffer: new ArrayBuffer(0),
      };
    }
    return { status: 404, headers: {}, text: "{}", arrayBuffer: new ArrayBuffer(0) };
  };

  const flow = await startGitHubDeviceFlow(http, "Iv23test");
  assert.equal(flow.userCode, "ABCD-1234");
  assert.equal((await pollGitHubDeviceToken(http, "Iv23test", flow.deviceCode, now)).status, "pending");
  assert.equal((await pollGitHubDeviceToken(http, "Iv23test", flow.deviceCode, now)).status, "slow_down");
  const done = await pollGitHubDeviceToken(http, "Iv23test", flow.deviceCode, now);
  assert.equal(done.status, "complete");
  assert.equal(done.accessToken, "ghu_initial");

  const settings = {
    authMethod: "device-flow",
    clientId: "Iv23test",
    owner: "octocat",
    repo: "journal-sync",
    branch: "main",
    token: done.accessToken,
    refreshToken: done.refreshToken,
    tokenExpiresAt: done.expiresAt, // expires in 10s (<60s buffer -> triggers refresh!)
    connectedUser: "",
    keepLastNCommits: 7,
    cooldownSeconds: 30,
  };
  const gh = new GitHubSyncProvider(() => settings, http, () => now, async () => { savedCount++; });
  const info = await gh.testConnection();
  assert.equal(info.login, "octocat");
  assert.equal(info.repoFullName, "octocat/journal-sync");
  assert.equal(info.isPrivate, true);
  assert.equal(info.canPush, true);
  assert.equal(seenAuthHeader, "Bearer ghu_refreshed");
  assert.equal(settings.refreshToken, "ghr_rotated_new");
  assert.equal(settings.connectedUser, "octocat");
  assert.ok(savedCount >= 2);
});

test("custom commit recovery (checkRemoteAtRef) and GitHub repo auto-detection/creation", async () => {
  const remote = new MemorySyncProvider("History");
  const dev = makeDevice("Phone", "dev-h", remote);
  await dev.storage.writeBytes("doc.md", utf8Encode("version ONE"));
  await dev.engine.initializeOrUnlockSyncKey("pw");
  await dev.engine.pushLocal({ manual: true });
  const c1 = remote.commits[0].sha;

  await dev.storage.writeBytes("doc.md", utf8Encode("version TWO"));
  await dev.engine.pushLocal({ manual: true });
  const commits = await remote.listCommits(10);
  assert.equal(commits.length, 2);

  // Recover version ONE from commit c1 without overwriting local yet
  const checkOld = await dev.engine.checkRemoteAtRef(c1);
  assert.equal(checkOld.hasDifferences, true);
  assert.equal(checkOld.diffRows[0].logicalPath, "doc.md");
  const restored = await dev.engine.resolveDiffRow({
    row: checkOld.diffRows[0],
    action: "use-remote",
    remoteManifest: checkOld.remoteManifest,
    refSha: c1,
  });
  assert.equal(restored.applied, true);
  assert.equal(utf8Decode(await dev.storage.readBytes("doc.md")), "version ONE");

  // GitHub fetchUserAndRepos (private only) + createPrivateRepo
  const ghSettings = { authMethod: "pat", clientId: "", owner: "", repo: "", branch: "main", token: "pat123", refreshToken: "", tokenExpiresAt: 0, connectedUser: "", keepLastNCommits: 7, cooldownSeconds: 30 };
  const gh = new GitHubSyncProvider(
    () => ghSettings,
    async (req) => {
      if (req.url === "https://api.github.com/user") {
        return { status: 200, headers: {}, text: JSON.stringify({ login: "alice" }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.includes("/user/repos?affiliation=")) {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify([
            { name: "public-one", full_name: "alice/public-one", private: false, default_branch: "main", owner: { login: "alice" } },
            { name: "my-vault", full_name: "alice/my-vault", private: true, default_branch: "main", owner: { login: "alice" } },
          ]),
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.url === "https://api.github.com/user/repos" && req.method === "POST") {
        const b = JSON.parse(req.body);
        assert.equal(b.private, true);
        assert.equal(b.auto_init, true);
        return { status: 201, headers: {}, text: JSON.stringify({ name: b.name, default_branch: "main", owner: { login: "alice" } }), arrayBuffer: new ArrayBuffer(0) };
      }
      return { status: 404, headers: {}, text: "{}", arrayBuffer: new ArrayBuffer(0) };
    },
  );
  const info = await gh.fetchUserAndRepos();
  assert.equal(info.login, "alice");
  assert.equal(info.repos.length, 1);
  assert.equal(info.repos[0].name, "my-vault");
  const created = await gh.createPrivateRepo("new-secret");
  assert.equal(created.owner, "alice");
  assert.equal(created.repo, "new-secret");

  // Empty repo fallback when PUT /contents returns 404 -> empty tree commit + POST /git/refs,
  // and still writes astralsync.vault.json in the subsequent tree!
  let fbHead = null;
  let wroteHeaderInTree = false;
  let createdEmptyTree = false;
  const ghFallback = new GitHubSyncProvider(
    () => ({ ...ghSettings, owner: "alice", repo: "empty-one", branch: "main" }),
    async (req) => {
      if (req.url.endsWith("/git/ref/heads/main") && req.method === "GET") {
        if (!fbHead) return { status: 404, headers: {}, text: "{}", arrayBuffer: new ArrayBuffer(0) };
        return { status: 200, headers: {}, text: JSON.stringify({ object: { sha: fbHead } }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.includes("/contents/") && req.method === "PUT") {
        return { status: 404, headers: {}, text: '{"message":"Not Found"}', arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.endsWith("/git/commits") && req.method === "POST") {
        const b = JSON.parse(req.body);
        if (b.tree === "4b825dc642cb6eb9a060e54bf8d69288fbee4904") createdEmptyTree = true;
        fbHead = createdEmptyTree && !b.parents.length ? "c-empty" : "c-next";
        return { status: 201, headers: {}, text: JSON.stringify({ sha: fbHead }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.endsWith("/git/refs") && req.method === "POST") {
        const b = JSON.parse(req.body);
        assert.equal(b.ref, "refs/heads/main");
        return { status: 201, headers: {}, text: JSON.stringify({ object: { sha: b.sha } }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.endsWith("/git/blobs") && req.method === "POST") {
        return { status: 201, headers: {}, text: JSON.stringify({ sha: "blob-1" }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.includes("/git/commits/") && req.method === "GET") {
        return { status: 200, headers: {}, text: JSON.stringify({ tree: { sha: "t-empty" } }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.endsWith("/git/trees") && req.method === "POST") {
        const b = JSON.parse(req.body);
        if (b.tree.some((e) => e.path === "astralsync.vault.json")) wroteHeaderInTree = true;
        return { status: 201, headers: {}, text: JSON.stringify({ sha: "t-next" }), arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.url.includes("/git/refs/heads/main") && req.method === "PATCH") {
        return { status: 200, headers: {}, text: JSON.stringify({ object: { sha: "c-next" } }), arrayBuffer: new ArrayBuffer(0) };
      }
      return { status: 404, headers: {}, text: "{}", arrayBuffer: new ArrayBuffer(0) };
    },
  );
  await ghFallback.commitRevision({
    expectedHeadRefSha: null,
    revisionId: "r-empty-fb",
    vaultHeader: { v: 1, purpose: "sync-vault", scopeId: "s", kdf: { alg: "argon2id", opsLimit: 3, memLimit: 67108864 }, keySlots: [] },
    manifestBytes: new Uint8Array([1, 2, 3]),
    newBlobs: {},
    retainedObjectIds: new Set(),
  });
  assert.equal(createdEmptyTree, true);
  assert.equal(wroteHeaderInTree, true);

  // If both Contents API and empty-tree commit fail with 404, throw actionable guidance
  const ghDenied = new GitHubSyncProvider(
    () => ({ ...ghSettings, owner: "alice", repo: "denied-one", branch: "main" }),
    async () => ({ status: 404, headers: {}, text: '{"message":"Not Found"}', arrayBuffer: new ArrayBuffer(0) }),
  );
  await assert.rejects(
    () =>
      ghDenied.commitRevision({
        expectedHeadRefSha: null,
        revisionId: "r-denied",
        manifestBytes: new Uint8Array([1]),
        newBlobs: {},
        retainedObjectIds: new Set(),
      }),
    /Contents: Read and write.*Add a README file/,
  );
});

test("removed lock scope is not resurrected on Pull, and unencrypted sync keeps LOCKED notes encrypted", async () => {
  const remote = new MemorySyncProvider("UnencRemote");
  const dev = makeDevice("Phone", "dev-u", remote);
  dev.state.settings.encryptedBackup = false;

  // Normal unlocked note + individually LOCKED note
  await dev.storage.writeBytes("open.md", utf8Encode("plain text note"));
  const lockScope = await dev.lockManager.createLockScope({
    scopeType: "note",
    targetPath: "secret.md",
    password: "item-pw",
    opsLimit: TEST_OPS,
    memLimit: TEST_MEM,
  });
  const encSecret = await dev.lockManager.encryptFileBytesForScope(
    "secret.md",
    utf8Encode("LOCKED_BODY_SECRET"),
    lockScope.scopeId,
  );
  await dev.storage.writeBytes("secret.md", encSecret);
  dev.lockManager.lockAll();

  // Push without sync password (unencrypted backup mode)
  const pushed = await dev.engine.pushLocal({ manual: true });
  assert.equal(pushed.pushed, true);

  // Confirm LOCKED note is STILL encrypted ciphertext in remote!
  const commit = remote.commits[0];
  for (const [, blob] of commit.tree.entries()) {
    assert.equal(Buffer.from(blob).toString("latin1").includes("LOCKED_BODY_SECRET"), false);
  }

  // Remove the lock scope locally (without pushing yet!) and run Pull checkRemote()
  dev.lockManager.removeScope(lockScope.scopeId);
  assert.equal(Object.keys(dev.lockManager.getScopes()).length, 0);
  await dev.engine.checkRemote();
  // MUST NOT zombie-resurrect the removed lock scope from remote manifest keyring!
  assert.equal(Object.keys(dev.lockManager.getScopes()).length, 0);
});
