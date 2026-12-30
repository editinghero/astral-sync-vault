import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  DEFAULT_GDRIVE_POLL_SECONDS,
  GoogleDriveSyncProvider,
  GOOGLE_DRIVE_FILE_SCOPE,
  LeaseConflictError,
  LockManager,
  MAX_SAFE_ENCRYPT_BYTES,
  MemorySyncProvider,
  SyncEngine,
  buildGoogleOAuthUrl,
  bytesEqual,
  computeDiffRows,
  createEncryptedExportArchive,
  createObsidianHttpClient,
  detectLockStateFromBytes,
  exchangeGoogleOAuthCode,
  extractEncryptedExportArchive,
  extractGoogleAuthCode,
  generatePkcePair,
  shouldIgnoreVaultPath,
  utf8Decode,
  utf8Encode,
} from "../.test-dist/core.mjs";

const TEST_OPS = 2;
const TEST_MEM = 8 * 1024 * 1024;

function makeMemoryStorage() {
  const files = new Map();
  const baseSnaps = new Map();
  let backupSeq = 0;
  return {
    files,
    async listVaultFiles() {
      return Array.from(files.keys()).sort();
    },
    async exists(p) {
      return files.has(p);
    },
    async readBytes(p) {
      const v = files.get(p);
      if (!v) throw new Error(`Missing: ${p}`);
      return new Uint8Array(v);
    },
    async writeBytes(p, data) {
      files.set(p, new Uint8Array(data));
    },
    async deleteFile(p) {
      files.delete(p);
    },
    async backupFile(p, tag, existingBytes) {
      const b = existingBytes ?? files.get(p);
      const bp = `.obsidian/plugins/astralsync/backups/${++backupSeq}-${tag}/${p}`;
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

function makeDriveMockServer() {
  let idSeq = 1;
  let folderId = "";
  const store = new Map(); // id -> { id, name, parent, mimeType, version, bytes, trashed }
  let resumableSessions = new Map();
  let expiredTokenOnce = false;
  let stale404Ids = new Set();
  const requests = [];

  function findMatching(name, parent, isFolder) {
    if (parent !== "root" && !store.has(parent)) return null;
    for (const f of store.values()) {
      if (f.trashed) continue;
      if (f.name !== name || f.parent !== parent) continue;
      const fIsFolder = f.mimeType === "application/vnd.google-apps.folder";
      if (fIsFolder === isFolder) return f;
    }
    return null;
  }

  function parseMultipart(bodyBuf, contentType) {
    const m = /boundary=([^\s;]+)/.exec(contentType);
    assert.ok(m, `Missing multipart boundary in ${contentType}`);
    const boundary = `--${m[1]}`;
    const raw = Buffer.from(bodyBuf);
    const firstEnd = raw.indexOf("\r\n\r\n");
    const jsonHeaderEnd = raw.indexOf("\r\n\r\n", firstEnd + 4);
    const firstPart = raw.subarray(raw.indexOf(boundary) + boundary.length + 2);
    const metaStart = firstPart.indexOf("\r\n\r\n") + 4;
    const nextBoundary = firstPart.indexOf(`\r\n${boundary}`);
    const metaJson = JSON.parse(firstPart.subarray(metaStart, nextBoundary).toString("utf8"));
    const secondPart = firstPart.subarray(nextBoundary + 2 + boundary.length + 2);
    const dataStart = secondPart.indexOf("\r\n\r\n") + 4;
    const endBoundary = secondPart.lastIndexOf(`\r\n${boundary}--`);
    const fileBytes = new Uint8Array(secondPart.subarray(dataStart, endBoundary));
    void jsonHeaderEnd;
    return { metaJson, fileBytes };
  }

  const http = async (req) => {
    requests.push({ method: req.method, url: req.url });
    if (req.url === "https://oauth2.googleapis.com/token") {
      const params = new URLSearchParams(String(req.body ?? ""));
      if (params.get("grant_type") === "authorization_code") {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            access_token: "fresh-access",
            refresh_token: "fresh-refresh",
            expires_in: 3600,
          }),
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (params.get("grant_type") === "refresh_token") {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            access_token: "rotated-access",
            refresh_token: "rotated-refresh",
            expires_in: 3600,
          }),
          arrayBuffer: new ArrayBuffer(0),
        };
      }
    }

    if (req.url.includes("/changes/startPageToken")) {
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ startPageToken: "tok-10" }),
        arrayBuffer: new ArrayBuffer(0),
      };
    }

    if (req.url.includes("/drive/v3/changes?")) {
      if (expiredTokenOnce) {
        expiredTokenOnce = false;
        return { status: 410, headers: {}, text: "gone", arrayBuffer: new ArrayBuffer(0) };
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          newStartPageToken: "tok-11",
          changes: [],
        }),
        arrayBuffer: new ArrayBuffer(0),
      };
    }

    // Resumable PUT upload
    if (req.url.startsWith("https://upload.example/session/")) {
      const sess = resumableSessions.get(req.url);
      assert.ok(sess, "Resumable session must exist");
      const bytes = req.body instanceof Uint8Array ? new Uint8Array(req.body) : new Uint8Array(req.body);
      let rec = sess.existingId ? store.get(sess.existingId) : undefined;
      if (rec) {
        rec.bytes = bytes;
        rec.version = String(Number(rec.version) + 1);
      } else {
        const id = `file_${idSeq++}`;
        rec = {
          id,
          name: sess.meta.name,
          parent: sess.meta.parents?.[0] ?? "root",
          mimeType: "application/octet-stream",
          version: "1",
          bytes,
          trashed: false,
        };
        store.set(id, rec);
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ id: rec.id, version: rec.version }),
        arrayBuffer: new ArrayBuffer(0),
      };
    }

    // Resumable init
    if (req.url.includes("uploadType=resumable")) {
      const meta = JSON.parse(String(req.body));
      const m = /\/files\/([^?]+)/.exec(req.url);
      const existingId = m ? decodeURIComponent(m[1]) : undefined;
      if (!existingId && meta.parents?.[0] && meta.parents[0] !== "root" && !store.has(meta.parents[0])) {
        return { status: 404, headers: {}, text: "parent not found", arrayBuffer: new ArrayBuffer(0) };
      }
      const loc = `https://upload.example/session/${idSeq++}`;
      resumableSessions.set(loc, { meta, existingId });
      return {
        status: 200,
        headers: { Location: loc },
        text: "",
        arrayBuffer: new ArrayBuffer(0),
      };
    }

    // Multipart upload POST/PATCH
    if (req.url.includes("uploadType=multipart")) {
      const ct = req.headers?.["Content-Type"] ?? "";
      const { metaJson, fileBytes } = parseMultipart(req.body, ct);
      const m = /\/files\/([^?]+)/.exec(req.url);
      const existingId = m ? decodeURIComponent(m[1]) : undefined;
      if (!existingId && metaJson.parents?.[0] && metaJson.parents[0] !== "root" && !store.has(metaJson.parents[0])) {
        return { status: 404, headers: {}, text: "parent not found", arrayBuffer: new ArrayBuffer(0) };
      }
      let rec = existingId ? store.get(existingId) : undefined;
      if (rec) {
        rec.bytes = fileBytes;
        rec.version = String(Number(rec.version) + 1);
      } else {
        const id = `file_${idSeq++}`;
        rec = {
          id,
          name: metaJson.name,
          parent: metaJson.parents?.[0] ?? "root",
          mimeType: "application/octet-stream",
          version: "1",
          bytes: fileBytes,
          trashed: false,
        };
        store.set(id, rec);
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ id: rec.id, version: rec.version }),
        arrayBuffer: new ArrayBuffer(0),
      };
    }

    // Create folder
    if (req.method === "POST" && req.url.endsWith("/drive/v3/files")) {
      const body = JSON.parse(String(req.body));
      const id = `folder_${idSeq++}`;
      folderId = id;
      store.set(id, {
        id,
        name: body.name,
        parent: "root",
        mimeType: body.mimeType,
        version: "1",
        bytes: new Uint8Array(0),
        trashed: false,
      });
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ id }),
        arrayBuffer: new ArrayBuffer(0),
      };
    }

    // Search files
    if (req.method === "GET" && req.url.includes("/drive/v3/files?q=")) {
      const u = new URL(req.url);
      const q = u.searchParams.get("q") ?? "";
      const nameM = /name = '([^']+)'/.exec(q);
      const parentM = /'([^']+)' in parents/.exec(q);
      const isFolder = q.includes("mimeType = 'application/vnd.google-apps.folder'");
      const found = nameM && parentM ? findMatching(nameM[1], parentM[1], isFolder) : null;
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          files: found ? [{ id: found.id, name: found.name, version: found.version }] : [],
        }),
        arrayBuffer: new ArrayBuffer(0),
      };
    }

    // Download media
    if (req.method === "GET" && req.url.includes("?alt=media")) {
      const m = /\/files\/([^?]+)/.exec(req.url);
      const id = m ? decodeURIComponent(m[1]) : "";
      if (stale404Ids.has(id)) {
        stale404Ids.delete(id);
        return { status: 404, headers: {}, text: "stale", arrayBuffer: new ArrayBuffer(0) };
      }
      const rec = store.get(id);
      if (!rec || rec.trashed) {
        return { status: 404, headers: {}, text: "not found", arrayBuffer: new ArrayBuffer(0) };
      }
      const copy = new Uint8Array(rec.bytes.byteLength);
      copy.set(rec.bytes);
      return {
        status: 200,
        headers: {},
        text: "",
        arrayBuffer: copy.buffer,
      };
    }

    // Metadata check for folder
    if (req.method === "GET" && /\/drive\/v3\/files\/[^?]+\?fields=id,trashed/.test(req.url)) {
      const m = /\/files\/([^?]+)/.exec(req.url);
      const id = m ? decodeURIComponent(m[1]) : "";
      const rec = store.get(id);
      if (!rec) return { status: 404, headers: {}, text: "missing", arrayBuffer: new ArrayBuffer(0) };
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ id: rec.id, trashed: rec.trashed }),
        arrayBuffer: new ArrayBuffer(0),
      };
    }

    throw new Error(`Unhandled mock Drive request: ${req.method} ${req.url}`);
  };

  return {
    http,
    store,
    requests,
    getFolderId: () => folderId,
    triggerExpiredChangesOnce: () => {
      expiredTokenOnce = true;
    },
    markStaleOnce: (id) => {
      stale404Ids.add(id);
    },
    deleteFolder: (id) => {
      store.delete(id);
    },
    listNamesInFolder: () =>
      Array.from(store.values())
        .filter((f) => f.parent === folderId && !f.trashed)
        .map((f) => f.name)
        .sort(),
  };
}

function makeSettings(deviceId, deviceName, gdriveSettings, encryptedBackup = true) {
  return {
    device: { deviceId, deviceName },
    kdf: { opsLimit: TEST_OPS, memLimit: TEST_MEM },
    setupCompleted: true,
    encryptedBackup,
    useSamePasswordForLocks: true,
    bootGateHeader: null,
    bootFailedAttempts: 0,
    bootLockoutUntil: 0,
    promptStartupMode: true,
    idleLockMinutes: 10,
    primaryProvider: "gdrive",
    secondaryProvider: "none",
    github: {
      authMethod: "pat",
      clientId: "",
      owner: "",
      repo: "",
      branch: "main",
      token: "",
      refreshToken: "",
      tokenExpiresAt: 0,
      connectedUser: "",
      keepLastNCommits: 7,
      cooldownSeconds: 30,
    },
    gdrive: gdriveSettings,
    lastSyncedRevisionId: null,
    lastPushedRevisionId: null,
    lastSyncedAt: null,
    lastSyncedByDevice: null,
    lastSyncedByDeviceId: null,
    lastRemoteHeadRefSha: null,
    paused: false,
  };
}

function makePending() {
  return {
    queuedConflicts: [],
    pendingLocalChanges: [],
    lastAutoApplied: [],
    lastError: null,
    lastAttemptAt: null,
    rateLimitedUntil: 0,
  };
}

test("Google Drive OAuth PKCE, refresh rotation, full SyncEngine push/pull, resumable >4MiB upload, 404/410 recovery", async () => {
  const server = makeDriveMockServer();

  // 1. PKCE + OAuth URL + token exchange
  const pkce = await generatePkcePair();
  assert.ok(pkce.codeVerifier.length >= 43);
  assert.ok(pkce.codeChallenge.length >= 43);
  const url = buildGoogleOAuthUrl({
    clientId: "cid-123",
    redirectUri: "http://127.0.0.1:53682/callback",
    codeChallenge: pkce.codeChallenge,
    state: "st",
  });
  assert.ok(url.includes(encodeURIComponent(GOOGLE_DRIVE_FILE_SCOPE)));

  const exchanged = await exchangeGoogleOAuthCode(server.http, {
    clientId: "cid-123",
    clientSecret: "csec-xyz",
    code: "auth-code",
    redirectUri: "http://127.0.0.1:53682/callback",
    codeVerifier: pkce.codeVerifier,
  });
  assert.equal(exchanged.accessToken, "fresh-access");
  assert.equal(exchanged.refreshToken, "fresh-refresh");

  // 2. Expired access token refreshes and persists rotated refresh_token
  const now = Date.now();
  const gdSettings = {
    clientId: "cid-123",
    clientSecret: "csec-xyz",
    accessToken: "expired",
    refreshToken: "old-refresh",
    tokenExpiresAt: now - 5000,
    rootFolderId: "",
    startPageToken: "",
    pollIntervalSeconds: 15,
  };
  let savedCount = 0;
  const gd1 = new GoogleDriveSyncProvider(
    () => gdSettings,
    async () => {
      savedCount++;
    },
    server.http,
    () => now,
  );
  const headEmpty = await gd1.getRemoteHead();
  assert.equal(headEmpty.exists, false);
  assert.equal(gdSettings.accessToken, "rotated-access");
  assert.equal(gdSettings.refreshToken, "rotated-refresh");
  assert.ok(savedCount >= 2);
  const testRes = await gd1.testConnection();
  assert.equal(testRes.ok, true);

  // 3. Full SyncEngine push with Markdown + binary attachment
  const st1 = makeMemoryStorage();
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 250, 255]);
  await st1.writeBytes("notes/hello.md", utf8Encode("Hello Drive"));
  await st1.writeBytes("assets/pic.png", pngBytes);

  const lm1 = new LockManager();
  let base1 = null;
  const s1 = makeSettings("dev-1", "Phone", gdSettings);
  const eng1 = new SyncEngine({
    storage: st1,
    lockManager: lm1,
    getSettings: () => s1,
    getPending: () => makePending(),
    getBaseManifest: () => base1,
    setBaseManifest: (m) => {
      base1 = m;
    },
    persistState: async () => undefined,
    getConfigDir: () => ".obsidian",
    nowFn: () => now,
  });
  eng1.setProviders(gd1, null);
  await eng1.initializeOrUnlockSyncKey("drive-master-pw");
  const pushed = await eng1.pushLocal({ manual: true });
  assert.equal(pushed.pushed, true);
  // Both small files (<= 10 KiB) pack into 1 encrypted ASPK block wrapped in ASENC.
  assert.equal(pushed.uploadedBlobCount, 1);

  // Remote folder must contain only opaque names (no note paths)
  const names = server.listNamesInFolder();
  assert.ok(names.includes("astralsync.vault.json"));
  assert.ok(names.includes("meta_latest.asm"));
  assert.equal(names.some((n) => n.includes("hello") || n.includes("pic")), false);

  // 4. Device 2 pulls from Google Drive and verifies binary PNG round-trip
  const st2 = makeMemoryStorage();
  const lm2 = new LockManager();
  let base2 = null;
  const gdSettings2 = { ...gdSettings, rootFolderId: "", startPageToken: "" };
  const gd2 = new GoogleDriveSyncProvider(() => gdSettings2, async () => undefined, server.http, () => now);
  const s2 = makeSettings("dev-2", "Laptop", gdSettings2);
  const eng2 = new SyncEngine({
    storage: st2,
    lockManager: lm2,
    getSettings: () => s2,
    getPending: () => makePending(),
    getBaseManifest: () => base2,
    setBaseManifest: (m) => {
      base2 = m;
    },
    persistState: async () => undefined,
    getConfigDir: () => ".obsidian",
    nowFn: () => now,
  });
  eng2.setProviders(gd2, null);
  await eng2.initializeOrUnlockSyncKey("drive-master-pw");

  // Force a stale cached 404 on meta_latest.asm to verify eviction + retry
  const metaRec = Array.from(server.store.values()).find((f) => f.name === "meta_latest.asm");
  assert.ok(metaRec);
  server.markStaleOnce(metaRec.id);
  const pullRes = await eng2.runAutoDrivePullStep();
  assert.deepEqual(pullRes.autoApplied.sort(), ["assets/pic.png", "notes/hello.md"]);
  assert.equal(utf8Decode(await st2.readBytes("notes/hello.md")), "Hello Drive");
  assert.ok(bytesEqual(await st2.readBytes("assets/pic.png"), pngBytes));

  // 5. Expired changes.list token (410) recovers cleanly
  gdSettings2.startPageToken = "expired-tok";
  server.triggerExpiredChangesOnce();
  const changes = await gd2.getChanges();
  assert.equal(changes.newStartPageToken, "tok-10");

  // 6. Lease conflict on stale expectedHeadRefSha
  await assert.rejects(
    () =>
      gd2.commitRevision({
        expectedHeadRefSha: "stale-ver",
        revisionId: "r2",
        manifestBytes: new Uint8Array([1]),
        newBlobs: {},
        retainedObjectIds: new Set(),
      }),
    LeaseConflictError,
  );

  // 7. Resumable upload (> 4 MiB) works end-to-end
  const bigBytes = new Uint8Array(4 * 1024 * 1024 + 512);
  bigBytes[0] = 0x25;
  bigBytes[1] = 0x50;
  bigBytes[bigBytes.length - 1] = 0xaa;
  const bigHead = await gd2.getRemoteHead();
  await gd2.commitRevision({
    expectedHeadRefSha: bigHead.headRefSha,
    revisionId: "r-big",
    manifestBytes: new Uint8Array([1, 2, 3]),
    newBlobs: { "obj/bigfile.asb": bigBytes },
    retainedObjectIds: new Set(["obj/bigfile.asb"]),
  });
  assert.ok(server.requests.some((r) => r.url.includes("uploadType=resumable")));
  const downloadedBig = await gd2.downloadBlob("obj/bigfile.asb");
  assert.ok(bytesEqual(downloadedBig, bigBytes));

  // 8. Deleted rootFolderId triggers refresh + retry on upload and succeeds in recreated folder
  const oldFolder = server.getFolderId();
  server.deleteFolder(oldFolder);
  const newHead = await gd1.commitRevision({
    expectedHeadRefSha: null,
    revisionId: "r-after-delete",
    manifestBytes: new Uint8Array([9, 9]),
    newBlobs: { "obj/after.asb": new Uint8Array([7, 8, 9]) },
    retainedObjectIds: new Set(["obj/after.asb"]),
  });
  assert.equal(newHead.revisionId, "r-after-delete");
  assert.notEqual(gdSettings.rootFolderId, oldFolder);
  assert.ok(server.store.has(gdSettings.rootFolderId));
});

test("multi-chunk binary attachment locking, offline-decrypt CLI, binary merge protection, 15MiB limit, and custom configDir", async () => {
  // Custom configDir ignore check
  assert.equal(shouldIgnoreVaultPath(".myconfig/plugins/astralsync/data.json", ".myconfig"), true);
  assert.equal(shouldIgnoreVaultPath(".obsidian/workspace.json", ".myconfig"), false);
  assert.equal(shouldIgnoreVaultPath("notes/a.md", ".myconfig"), false);

  // 2.3 MiB binary attachment (multi-chunk: 3 chunks of 1 MiB)
  const size = 2 * 1024 * 1024 + 300_000;
  const bin = new Uint8Array(size);
  bin.set([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37], 0); // %PDF-1.7
  for (let i = 8; i < size; i++) bin[i] = (i * 31 + 7) & 0xff;

  const lm = new LockManager();
  const scope = await lm.createLockScope({
    scopeType: "note",
    targetPath: "docs/scan.pdf",
    password: "attach-password",
    opsLimit: TEST_OPS,
    memLimit: TEST_MEM,
  });
  const encrypted = await lm.encryptFileBytesForScope("docs/scan.pdf", bin, scope.scopeId);
  const det = detectLockStateFromBytes("docs/scan.pdf", encrypted);
  assert.equal(det.lockState, "locked");
  assert.equal(det.scopeId, scope.scopeId);

  lm.lockAll();
  assert.equal(lm.isScopeUnlocked(scope.scopeId), false);
  await lm.unlockEnvelopeWithPassword("docs/scan.pdf", encrypted, "attach-password");
  const dec = await lm.decryptFileBytesInMemory("docs/scan.pdf", encrypted);
  assert.ok(bytesEqual(dec.plaintext, bin));

  // Verify standalone offline-decrypt.mjs handles multi-chunk binary attachment cleanly
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-att-"));
  try {
    const encPath = path.join(tmpDir, "scan.pdf.enc");
    const outPath = path.join(tmpDir, "scan.pdf.out");
    fs.writeFileSync(encPath, encrypted);
    execFileSync("node", ["scripts/offline-decrypt.mjs", encPath, outPath, "--password-stdin"], {
      input: "attach-password",
    });
    assert.ok(bytesEqual(new Uint8Array(fs.readFileSync(outPath)), bin));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Export archive round-trip with binary attachment
  const archive = await createEncryptedExportArchive(
    [{ logicalPath: "docs/scan.pdf", lockState: "unlocked", data: bin }],
    "exp-pw",
    TEST_OPS,
    TEST_MEM,
  );
  const extracted = await extractEncryptedExportArchive(archive, "exp-pw");
  assert.equal(extracted.files.length, 1);
  assert.ok(bytesEqual(extracted.files[0].data, bin));

  // Binary merge protection keeps both copies without UTF-8 corruption
  const st = makeMemoryStorage();
  const rawLocal = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xaa]);
  const rawRemote = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xfe, 0x01, 0xbb]);
  await st.writeBytes("img/a.png", rawLocal);
  const server = makeDriveMockServer();
  const gdSettings = {
    clientId: "cid",
    clientSecret: "",
    accessToken: "atk",
    refreshToken: "",
    tokenExpiresAt: Date.now() + 3600_000,
    rootFolderId: "",
    startPageToken: "",
    pollIntervalSeconds: 15,
  };
  const gd = new GoogleDriveSyncProvider(() => gdSettings, async () => undefined, server.http);
  const eng = new SyncEngine({
    storage: st,
    lockManager: new LockManager(),
    getSettings: () => makeSettings("d1", "Phone", gdSettings, false),
    getPending: () => makePending(),
    getBaseManifest: () => null,
    setBaseManifest: () => undefined,
    persistState: async () => undefined,
    getConfigDir: () => ".obsidian",
  });
  eng.setProviders(gd, null);
  await gd.commitRevision({
    expectedHeadRefSha: null,
    revisionId: "r-img",
    manifestBytes: utf8Encode("{}"),
    newBlobs: { "obj/imgremote.asb": rawRemote },
    retainedObjectIds: new Set(["obj/imgremote.asb"]),
  });
  const mergeRes = await eng.resolveDiffRow({
    row: {
      id: "img/a.png",
      logicalPath: "img/a.png",
      itemName: "a.png",
      folder: "img",
      changeType: "conflict",
      localStatus: "edited",
      remoteStatus: "edited",
      syncedBy: "Laptop",
      syncedAt: "2026-12-30T00:00:00Z",
      isLocked: false,
      requiresConfirmation: false,
      remoteEntry: {
        logicalPath: "img/a.png",
        remoteObjectId: "obj/imgremote.asb",
        contentHash: "h2",
        plainSize: rawRemote.length,
        lockState: "unlocked",
      },
      availableActions: ["keep-local", "use-remote", "merge", "keep-both"],
    },
    action: "merge",
    remoteManifest: {
      v: 1,
      revisionId: "rev12345",
      parentRevisionId: null,
      deviceId: "d2",
      deviceName: "Laptop",
      syncedAt: "2026-12-30T00:00:00Z",
      files: {},
      keyring: {},
    },
  });
  assert.equal(mergeRes.applied, false);
  assert.ok(mergeRes.conflictCopyPath);
  assert.ok(bytesEqual(await st.readBytes("img/a.png"), rawLocal));
  assert.ok(bytesEqual(await st.readBytes(mergeRes.conflictCopyPath), rawRemote));

  // Oversized >15 MiB file is skipped (never uploaded unencrypted and never aborts the push!)
  const stHuge = makeMemoryStorage();
  stHuge.files.set("notes/ok.md", utf8Encode("still pushed"));
  stHuge.files.set("video/huge.mp4", new Uint8Array(MAX_SAFE_ENCRYPT_BYTES + 1));
  const pendingHuge = makePending();
  const engHuge = new SyncEngine({
    storage: stHuge,
    lockManager: new LockManager(),
    getSettings: () => makeSettings("d1", "Phone", gdSettings, true),
    getPending: () => pendingHuge,
    getBaseManifest: () => null,
    setBaseManifest: () => undefined,
    persistState: async () => undefined,
    getConfigDir: () => ".obsidian",
  });
  engHuge.setProviders(gd, null);
  await engHuge.initializeOrUnlockSyncKey("pw-huge");
  const hugeRes = await engHuge.pushLocal({ manual: true, afterDiffReview: true });
  assert.equal(hugeRes.pushed, true);
  assert.equal(hugeRes.uploadedBlobCount, 1);
  assert.equal(hugeRes.skippedLargeFiles.length, 1);
  assert.equal(hugeRes.skippedLargeFiles[0].path, "video/huge.mp4");
  assert.equal(hugeRes.skippedLargeFiles[0].operation, "push");
  assert.equal(pendingHuge.skippedLargeFiles.length, 1);

  // Unencrypted Google Drive mode (no master password): pushes plaintext notes directly,
  // keeps individually LOCKED notes as ASENC ciphertext, writes NO astralsync.vault.json,
  // and pulls cleanly on a second device without needing a sync key!
  const unencServer = makeDriveMockServer();
  const unencGdCfg = {
    clientId: "cid",
    clientSecret: "",
    accessToken: "atk",
    refreshToken: "",
    tokenExpiresAt: Date.now() + 3600_000,
    rootFolderId: "",
    startPageToken: "",
    pollIntervalSeconds: 15,
  };
  const unencGd1 = new GoogleDriveSyncProvider(() => unencGdCfg, async () => undefined, unencServer.http);
  const stU1 = makeMemoryStorage();
  const lmU1 = new LockManager();
  await stU1.writeBytes("notes/plain.md", utf8Encode("PLAIN_DRIVE_NOTE"));
  const lockU = await lmU1.createLockScope({
    scopeType: "note",
    targetPath: "notes/secret.md",
    password: "item-only-pw",
    opsLimit: TEST_OPS,
    memLimit: TEST_MEM,
  });
  await stU1.writeBytes(
    "notes/secret.md",
    await lmU1.encryptFileBytesForScope("notes/secret.md", utf8Encode("SECRET_DRIVE_LOCKED"), lockU.scopeId),
  );
  lmU1.lockAll();
  let baseU1 = null;
  const engU1 = new SyncEngine({
    storage: stU1,
    lockManager: lmU1,
    getSettings: () => makeSettings("du1", "Phone", unencGdCfg, false),
    getPending: () => makePending(),
    getBaseManifest: () => baseU1,
    setBaseManifest: (m) => {
      baseU1 = m;
    },
    persistState: async () => undefined,
    getConfigDir: () => ".obsidian",
  });
  engU1.setProviders(unencGd1, null);
  const pushU1 = await engU1.pushLocal({ manual: true });
  assert.equal(pushU1.pushed, true);
  assert.equal(pushU1.uploadedBlobCount, 2);
  const unencNames = unencServer.listNamesInFolder();
  assert.equal(unencNames.includes("astralsync.vault.json"), false);
  assert.ok(unencNames.includes("meta_latest.asm"));
  // Verify locked note ciphertext on Drive never leaks plaintext!
  for (const rec of unencServer.store.values()) {
    const asText = Buffer.from(rec.bytes).toString("latin1");
    assert.equal(asText.includes("SECRET_DRIVE_LOCKED"), false);
  }

  // Second device pulls unencrypted Drive vault with NO master password
  const unencGdCfg2 = { ...unencGdCfg, rootFolderId: "", startPageToken: "" };
  const unencGd2 = new GoogleDriveSyncProvider(() => unencGdCfg2, async () => undefined, unencServer.http);
  const stU2 = makeMemoryStorage();
  const lmU2 = new LockManager();
  let baseU2 = null;
  const engU2 = new SyncEngine({
    storage: stU2,
    lockManager: lmU2,
    getSettings: () => makeSettings("du2", "PC", unencGdCfg2, false),
    getPending: () => makePending(),
    getBaseManifest: () => baseU2,
    setBaseManifest: (m) => {
      baseU2 = m;
    },
    persistState: async () => undefined,
    getConfigDir: () => ".obsidian",
  });
  engU2.setProviders(unencGd2, null);
  const pullU2 = await engU2.runAutoDrivePullStep();
  assert.deepEqual(pullU2.autoApplied.sort(), ["notes/plain.md", "notes/secret.md"]);
  assert.equal(utf8Decode(await stU2.readBytes("notes/plain.md")), "PLAIN_DRIVE_NOTE");
  const secretRawU2 = await stU2.readBytes("notes/secret.md");
  assert.equal(utf8Decode(secretRawU2).includes("SECRET_DRIVE_LOCKED"), false);
  const decSecretU2 = await lmU2.unlockEnvelopeWithPassword("notes/secret.md", secretRawU2, "item-only-pw");
  assert.equal(utf8Decode(decSecretU2.plaintext), "SECRET_DRIVE_LOCKED");

  // Unencrypted secondary backup: Memory/GitHub -> Google Drive, reverse Google Drive -> Memory/GitHub,
  // same-provider guard, catch-up when primary is unchanged, and non-fatal secondary error handling.
  const priMem = new MemorySyncProvider("PrimaryMem");
  const secSrv = makeDriveMockServer();
  const secGd = new GoogleDriveSyncProvider(() => ({ ...unencGdCfg, rootFolderId: "" }), async () => undefined, secSrv.http);
  const stSec = makeMemoryStorage();
  await stSec.writeBytes("notes/mirror.md", utf8Encode("MIRROR_UNENC"));
  let baseSec = null;
  const settingsSec = makeSettings("ds1", "PC", unencGdCfg, false);
  const pendingSec = makePending();
  const engSec = new SyncEngine({
    storage: stSec,
    lockManager: new LockManager(),
    getSettings: () => settingsSec,
    getPending: () => pendingSec,
    getBaseManifest: () => baseSec,
    setBaseManifest: (m) => {
      baseSec = m;
    },
    persistState: async () => undefined,
    getConfigDir: () => ".obsidian",
  });
  engSec.setProviders(priMem, secGd);
  const pushSec = await engSec.pushLocal({ manual: true });
  assert.equal(pushSec.secondaryBackedUp, true);
  assert.equal(pushSec.secondaryError, undefined);
  assert.equal(secSrv.listNamesInFolder().includes("meta_latest.asm"), true);
  assert.equal(secSrv.listNamesInFolder().includes("astralsync.vault.json"), false);
  // Zero multipart/related uploads should be used anywhere across Drive requests.
  assert.equal(server.requests.some((r) => r.url.includes("uploadType=multipart")), false);
  assert.equal(secSrv.requests.some((r) => r.url.includes("uploadType=multipart")), false);

  // Catch-up: attaching a fresh empty secondary when primary is already up to date still backs it up once.
  const freshSecSrv = makeDriveMockServer();
  const freshSecGd = new GoogleDriveSyncProvider(
    () => ({ ...unencGdCfg, rootFolderId: "" }),
    async () => undefined,
    freshSecSrv.http,
  );
  engSec.setProviders(priMem, freshSecGd);
  const catchUpPush = await engSec.pushLocal({ manual: true });
  assert.equal(catchUpPush.pushed, true);
  assert.equal(catchUpPush.uploadedBlobCount, 0);
  assert.equal(catchUpPush.secondaryBackedUp, true);
  assert.equal(freshSecSrv.listNamesInFolder().includes("meta_latest.asm"), true);
  // Calling push again when both already match skips redundant secondary upload.
  const noopPush = await engSec.pushLocal({ manual: true });
  assert.equal(noopPush.secondaryBackedUp, false);

  // Reverse direction: Google Drive primary -> Memory secondary.
  const revPriSrv = makeDriveMockServer();
  const revPriGd = new GoogleDriveSyncProvider(
    () => ({ ...unencGdCfg, rootFolderId: "" }),
    async () => undefined,
    revPriSrv.http,
  );
  const revSecMem = new MemorySyncProvider("SecondaryMem");
  const stRev = makeMemoryStorage();
  await stRev.writeBytes("notes/rev.md", utf8Encode("REV_MIRROR"));
  let baseRev = null;
  const engRev = new SyncEngine({
    storage: stRev,
    lockManager: new LockManager(),
    getSettings: () => makeSettings("ds2", "Phone", unencGdCfg, false),
    getPending: () => makePending(),
    getBaseManifest: () => baseRev,
    setBaseManifest: (m) => {
      baseRev = m;
    },
    persistState: async () => undefined,
    getConfigDir: () => ".obsidian",
  });
  engRev.setProviders(revPriGd, revSecMem);
  const pushRev = await engRev.pushLocal({ manual: true });
  assert.equal(pushRev.pushed, true);
  assert.equal(pushRev.secondaryBackedUp, true);
  assert.equal((await revSecMem.getRemoteHead()).exists, true);

  // Same-provider guard: two Google Drive providers refuse duplicate secondary commit.
  const dupGd = new GoogleDriveSyncProvider(
    () => ({ ...unencGdCfg, rootFolderId: "" }),
    async () => undefined,
    secSrv.http,
  );
  engRev.setProviders(revPriGd, dupGd);
  assert.equal(await engRev.backupToSecondary(baseRev, {}), false);

  // Failing secondary backup does not fail primary push; reports secondaryError instead.
  const failingSec = new GoogleDriveSyncProvider(
    () => ({ ...unencGdCfg, rootFolderId: "" }),
    async () => undefined,
    async () => ({
      status: 403,
      headers: {},
      text: JSON.stringify({ error: { message: "Insufficient permissions" } }),
      arrayBuffer: new ArrayBuffer(0),
    }),
  );
  const pendingFail = makePending();
  let baseFail = null;
  const stFail = makeMemoryStorage();
  await stFail.writeBytes("notes/fail-sec.md", utf8Encode("PRIMARY_OK"));
  const engFail = new SyncEngine({
    storage: stFail,
    lockManager: new LockManager(),
    getSettings: () => makeSettings("ds3", "Phone", unencGdCfg, false),
    getPending: () => pendingFail,
    getBaseManifest: () => baseFail,
    setBaseManifest: (m) => {
      baseFail = m;
    },
    persistState: async () => undefined,
    getConfigDir: () => ".obsidian",
  });
  engFail.setProviders(new MemorySyncProvider("PriOK"), failingSec);
  const failPush = await engFail.pushLocal({ manual: true });
  assert.equal(failPush.pushed, true);
  assert.equal(failPush.secondaryBackedUp, false);
  assert.ok(failPush.secondaryError && failPush.secondaryError.includes("Insufficient permissions"));
  assert.ok(pendingFail.lastError && pendingFail.lastError.includes("Secondary backup failed"));

  // extractGoogleAuthCode helper handles full URL, query string, and raw code.
  assert.equal(
    extractGoogleAuthCode("http://127.0.0.1:53682/callback?state=astralsync&code=abc%2F123&scope=drive.file"),
    "abc/123",
  );
  assert.equal(extractGoogleAuthCode("?code=xyz987"), "xyz987");
  assert.equal(extractGoogleAuthCode("raw-code-42"), "raw-code-42");

  // createObsidianHttpClient promotes Content-Type header to top-level contentType param.
  let capturedReq = null;
  const obsHttp = createObsidianHttpClient(async (params) => {
    capturedReq = params;
    return { status: 200, headers: {}, text: "ok", arrayBuffer: new ArrayBuffer(0) };
  });
  await obsHttp({
    url: "https://example.com/upload",
    method: "PUT",
    headers: {
      Authorization: "Bearer tok",
      "Content-Type": "application/octet-stream",
    },
    body: new Uint8Array([1, 2, 3]),
  });
  assert.equal(capturedReq.contentType, "application/octet-stream");
  assert.equal(capturedReq.headers.Authorization, "Bearer tok");
  assert.equal(capturedReq.headers["Content-Type"], undefined);
});

test("empty remote has zero false conflicts, local-only files never queue as conflicts, scanCache avoids redundant reads, and resetSyncBaseline clears stale state", async () => {
  // 1. Stale baseManifest from another provider + empty remote (remoteManifest = null)
  // must report unpushed local additions, never conflicts or remote deletions.
  const staleBase = {
    v: 1,
    revisionId: "old-gh-rev",
    parentRevisionId: null,
    deviceId: "d1",
    deviceName: "Phone",
    syncedAt: "2026-12-01T00:00:00Z",
    files: {
      "a.md": {
        logicalPath: "a.md",
        remoteObjectId: "obj/old.asb",
        contentHash: "oldhash",
        plainSize: 5,
        lockState: "unlocked",
      },
      "b.md": {
        logicalPath: "b.md",
        remoteObjectId: "obj/old2.asb",
        contentHash: "samehash",
        plainSize: 5,
        lockState: "unlocked",
      },
    },
    keyring: {},
  };
  const emptyRemoteRows = computeDiffRows({
    baseManifest: staleBase,
    localFiles: {
      "a.md": { logicalPath: "a.md", contentHash: "newhash", plainSize: 8, lockState: "unlocked" },
      "b.md": { logicalPath: "b.md", contentHash: "samehash", plainSize: 5, lockState: "unlocked" },
    },
    remoteManifest: null,
    localDeviceId: "d1",
    localDeviceName: "Phone",
  });
  assert.equal(emptyRemoteRows.some((r) => r.changeType === "conflict"), false);
  assert.equal(emptyRemoteRows.some((r) => r.changeType === "deleted"), false);
  assert.equal(emptyRemoteRows.every((r) => r.changeType === "added" && r.remoteStatus === "absent"), true);

  // 2. Drive auto-pull with an empty manifest (0 remote files) and many local files
  // must NOT queue local-only files into queuedConflicts.
  const srv = makeDriveMockServer();
  const gdCfg = {
    clientId: "cid",
    clientSecret: "",
    accessToken: "atk",
    refreshToken: "",
    tokenExpiresAt: Date.now() + 3600_000,
    rootFolderId: "",
    startPageToken: "",
    pollIntervalSeconds: 15,
  };
  const gd = new GoogleDriveSyncProvider(() => gdCfg, async () => undefined, srv.http);
  const files = new Map([
    ["n1.md", utf8Encode("one")],
    ["n2.md", utf8Encode("two")],
    ["n3.md", utf8Encode("three")],
  ]);
  const mtimes = new Map([
    ["n1.md", 1000],
    ["n2.md", 1000],
    ["n3.md", 1000],
  ]);
  let readCount = 0;
  const cachedStorage = {
    async listVaultFiles() {
      return Array.from(files.keys()).sort();
    },
    async exists(p) {
      return files.has(p);
    },
    async getFileStat(p) {
      const b = files.get(p);
      return b ? { size: b.length, mtime: mtimes.get(p) ?? 0 } : null;
    },
    async readBytes(p) {
      readCount++;
      return new Uint8Array(files.get(p));
    },
    async writeBytes(p, data) {
      files.set(p, new Uint8Array(data));
      mtimes.set(p, (mtimes.get(p) ?? 0) + 1);
    },
    async deleteFile(p) {
      files.delete(p);
    },
    async backupFile(p) {
      return p;
    },
    async saveEncryptedBaseSnapshot() {},
    async readEncryptedBaseSnapshot() {
      return null;
    },
  };
  const settings = makeSettings("d-scan", "Phone", gdCfg, false);
  settings.lastSyncedRevisionId = "old-gh-rev";
  settings.lastPushedRevisionId = "old-gh-rev";
  settings.lastRemoteHeadRefSha = "old-gh-sha";
  const pending = makePending();
  pending.queuedConflicts = [{ id: "stale", logicalPath: "stale.md" }];
  let baseManifest = staleBase;
  const eng = new SyncEngine({
    storage: cachedStorage,
    lockManager: new LockManager(),
    getSettings: () => settings,
    getPending: () => pending,
    getBaseManifest: () => baseManifest,
    setBaseManifest: (m) => {
      baseManifest = m;
    },
    persistState: async () => undefined,
    getConfigDir: () => ".obsidian",
  });
  eng.setProviders(gd, null);

  // Empty Drive clears stale queuedConflicts and does zero local disk reads!
  const emptyAuto = await eng.runAutoDrivePullStep();
  assert.deepEqual(emptyAuto.queuedConflicts, []);
  assert.equal(pending.queuedConflicts.length, 0);
  assert.equal(readCount, 0);

  // Commit an empty remote manifest (0 files) on Drive -> still 0 conflicts for local-only files!
  await gd.commitRevision({
    expectedHeadRefSha: null,
    revisionId: "empty-remote-rev",
    manifestBytes: utf8Encode(
      JSON.stringify({
        v: 1,
        revisionId: "empty-remote-rev",
        parentRevisionId: null,
        deviceId: "other-dev",
        deviceName: "Other",
        syncedAt: "2026-12-30T00:00:00Z",
        files: {},
        keyring: {},
      }),
    ),
    newBlobs: {},
    retainedObjectIds: new Set(),
  });
  eng.resetSyncBaseline();
  assert.equal(baseManifest, null);
  assert.equal(settings.lastRemoteHeadRefSha, null);
  assert.equal(pending.queuedConflicts.length, 0);

  const zeroRemoteAuto = await eng.runAutoDrivePullStep();
  assert.deepEqual(zeroRemoteAuto.autoApplied, []);
  assert.deepEqual(zeroRemoteAuto.queuedConflicts, []);
  assert.equal(pending.queuedConflicts.length, 0);
  assert.equal(readCount, 3); // First scan reads 3 files.

  // Second scan with unchanged size+mtime reads ZERO files from disk!
  await eng.scanLocalFiles();
  assert.equal(readCount, 3);

  // invalidateScanCache forces a re-read of just that one file.
  eng.invalidateScanCache("n2.md");
  await eng.scanLocalFiles();
  assert.equal(readCount, 4);
});

test("secondary backup reuses primary encrypted blobs, uploads only changed blocks, and resets progress bar cleanly", async () => {
  const pri = new MemorySyncProvider("Primary");
  const secSrv = makeDriveMockServer();
  const gdCfg = {
    clientId: "cid",
    clientSecret: "",
    accessToken: "atk",
    refreshToken: "",
    tokenExpiresAt: Date.now() + 3600_000,
    rootFolderId: "",
    startPageToken: "",
    pollIntervalSeconds: 15,
  };
  const sec = new GoogleDriveSyncProvider(() => gdCfg, async () => undefined, secSrv.http);
  const st = makeMemoryStorage();
  await st.writeBytes("a.md", utf8Encode("alpha"));
  await st.writeBytes("b.md", utf8Encode("beta"));
  // Track local reads explicitly during push; secondary must NEVER re-read local files.
  let localReads = 0;
  const countedStorage = {
    ...st,
    async readBytes(p) {
      localReads++;
      return st.readBytes(p);
    },
  };
  const settings = makeSettings("d-reuse", "PC", gdCfg, true);
  let base = null;
  const eng = new SyncEngine({
    storage: countedStorage,
    lockManager: new LockManager(),
    getSettings: () => settings,
    getPending: () => makePending(),
    getBaseManifest: () => base,
    setBaseManifest: (m) => {
      base = m;
    },
    persistState: async () => undefined,
    getConfigDir: () => ".obsidian",
    packThresholdBytes: 0, // force standalone encrypted blobs per file so incremental upload count is exact
    packTargetBytes: 7 * 1024 * 1024,
  });
  eng.setProviders(pri, sec);
  await eng.initializeOrUnlockSyncKey("reuse-pw");

  const priEvents = [];
  const secEvents = [];
  const p1 = await eng.pushLocal({
    manual: true,
    onProgress: (pct, step) => priEvents.push({ pct, step }),
    onSecondaryProgress: (pct, step) => secEvents.push({ pct, step }),
  });
  assert.equal(p1.pushed, true);
  assert.equal(p1.uploadedBlobCount, 2);
  assert.equal(p1.secondaryBackedUp, true);
  assert.ok(priEvents.some((e) => e.pct === 100 && e.step.includes("Completed primary backup")));
  assert.equal(secEvents[0].pct, 0);
  assert.ok(secEvents[0].step.includes("Starting secondary backup"));
  assert.equal(secEvents[secEvents.length - 1].pct, 100);
  const uploadsAfterP1 = secSrv.requests.filter(
    (r) => r.method === "POST" && r.url.includes("uploadType=resumable"),
  ).length;
  // First push uploads vault header + 2 blobs + manifest = 4 resumable creates.
  assert.equal(uploadsAfterP1, 4);

  // Edit ONLY 1 file ("b.md"). Primary reads each file to scan (2 reads + 1 read to encrypt "b.md" = 3),
  // and secondary must upload ONLY the 1 changed blob (NOT "a.md", NOT vault header)!
  localReads = 0;
  await st.writeBytes("b.md", utf8Encode("beta updated"));
  const p2 = await eng.pushLocal({
    manual: true,
    onProgress: () => undefined,
    onSecondaryProgress: () => undefined,
  });
  assert.equal(p2.pushed, true);
  assert.equal(p2.uploadedBlobCount, 1);
  assert.equal(p2.secondaryBackedUp, true);
  assert.equal(localReads, 3); // zero extra reads for secondary!
  const newUploadsP2 =
    secSrv.requests.filter((r) => r.method === "POST" && r.url.includes("uploadType=resumable")).length -
    uploadsAfterP1;
  assert.equal(newUploadsP2, 1); // ONLY the 1 changed encrypted block was created on Drive!
  // Primary and secondary share identical object IDs!
  assert.equal(
    Buffer.from(await pri.readLatestManifest()).equals(Buffer.from(await sec.readLatestManifest())),
    true,
  );
  // Default Google Drive auto-sync interval is 30 seconds.
  assert.equal(DEFAULT_GDRIVE_POLL_SECONDS, 30);
});
