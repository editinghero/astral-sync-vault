import type {
  AstralSyncSettings,
  DiffRow,
  LocalFileSnapshot,
  PendingSyncState,
  SkippedLargeFile,
  StartupMode,
  SyncFileEntry,
  SyncFileSegment,
  SyncManifest,
  SyncStatus,
  SyncVaultHeader,
} from "../types";
import { concatBytes, isMarkdownPath, utf8Decode, utf8Encode } from "../crypto/encoding";
import {
  PACK_MAX_BYTES,
  PACK_TARGET_BYTES,
  resolveMaxEncryptBytes,
  SMALL_FILE_PACK_THRESHOLD_BYTES,
} from "../types";
import {
  buildPack,
  estimatePackedEntrySize,
  extractFileFromPack,
  PACK_HEADER_BYTES,
  type PackInputEntry,
} from "../crypto/pack";
import {
  blake2b256Hex,
  createSyncVaultHeader,
  decryptEnvelopeWithDek,
  encryptEnvelope,
  hasEnvelopeMagic,
  randomIdHex,
  unlockSyncVaultHeader,
  zeroBytes,
} from "../crypto/envelope";
import {
  detectLockStateFromBytes,
  type LockManager,
} from "../lock/lock-manager";
import { threeWayMerge } from "../diff/text-diff";
import {
  buildConflictCopyPath,
  computeDiffRows,
  evaluateRemoteRevision,
  type RemoteRevisionCheckResult,
} from "./manifest";
import { LeaseConflictError, RateLimitError, type SyncProvider } from "./providers/types";

export interface VaultStorage {
  listVaultFiles(opts?: { includeConfigDir?: boolean }): Promise<string[]>;
  readBytes(logicalPath: string): Promise<Uint8Array>;
  writeBytes(logicalPath: string, data: Uint8Array): Promise<void>;
  deleteFile(logicalPath: string): Promise<void>;
  exists(logicalPath: string): Promise<boolean>;
  getFileSize?(logicalPath: string): Promise<number>;
  getFileStat?(logicalPath: string): Promise<{ size: number; mtime: number } | null>;
  backupFile(
    logicalPath: string,
    tag: string,
    existingBytes?: Uint8Array,
  ): Promise<string>;
  saveEncryptedBaseSnapshot(objectKey: string, encryptedBytes: Uint8Array): Promise<void>;
  readEncryptedBaseSnapshot(objectKey: string): Promise<Uint8Array | null>;
}

export interface PullCheckResult {
  status: SyncStatus;
  revisionCheck: RemoteRevisionCheckResult;
  remoteManifest: SyncManifest | null;
  remoteHeadRefSha: string | null;
  diffRows: DiffRow[];
  hasDifferences: boolean;
}

export interface PushResult {
  pushed: boolean;
  revisionId: string | null;
  uploadedBlobCount: number;
  secondaryBackedUp: boolean;
  secondaryError?: string;
  skippedLargeFiles: SkippedLargeFile[];
  reason?: string;
}

export interface ResolveActionOptions {
  row: DiffRow;
  action: "keep-local" | "use-remote" | "merge" | "keep-both";
  remoteManifest: SyncManifest;
  confirmedDestructive?: boolean;
  refSha?: string; // optional commit SHA when restoring from an older commit
}

export interface ResolveActionResult {
  applied: boolean;
  backupPath?: string;
  conflictCopyPath?: string;
  needsConfirmation?: boolean;
  confirmationReason?: "deletion" | "large-replacement";
  needsUnlock?: boolean;
  hadMergeConflict?: boolean;
  message: string;
}

const STATIC_IGNORED_PREFIXES = [".trash/", ".git/"];

export function isConfigPath(logicalPath: string, configDir: string): boolean {
  const normPath = logicalPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const normConfig = configDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normConfig) return false;
  return normPath === normConfig || normPath.startsWith(`${normConfig}/`);
}

export function shouldIgnoreVaultPath(
  logicalPath: string,
  configDir: string,
  includeConfigDir = false,
): boolean {
  const normPath = logicalPath.replace(/\\/g, "/").replace(/^\/+/, "");
  // Reject absolute paths, Windows drive letters, or parent traversal segments.
  if (!normPath || /^[A-Za-z]:/.test(normPath) || normPath.split("/").some((s) => s === "..")) {
    return true;
  }
  if (STATIC_IGNORED_PREFIXES.some((prefix) => normPath.startsWith(prefix))) {
    return true;
  }
  const baseName = normPath.split("/").pop()?.toLowerCase() ?? "";
  if (baseName === ".ds_store" || baseName === "thumbs.db") {
    return true;
  }
  const normConfig = configDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normConfig) return false;
  if (normPath === normConfig || normPath.startsWith(`${normConfig}/`)) {
    if (!includeConfigDir) return true;
    const rel = normPath === normConfig ? "" : normPath.slice(normConfig.length + 1);
    if (!rel) return true;
    // Always exclude AstralSync's own folder (secrets, data.json, backups, base, exports)
    if (rel === "plugins/astralsync" || rel.startsWith("plugins/astralsync/")) return true;
    // Always exclude volatile workspace layouts, vault-path registry, caches, logs, and node_modules
    if (/^workspace(?:-mobile)?\.json$/i.test(rel)) return true;
    if (rel.toLowerCase() === "obsidian.json") return true;
    if (rel.toLowerCase().endsWith(".log") || rel.toLowerCase().endsWith(".tmp")) return true;
    if (rel === "cache" || rel.startsWith("cache/")) return true;
    if (rel.split("/").includes("node_modules")) return true;
    return false;
  }
  return false;
}

function remapRestoredPath(
  logicalPath: string,
  sourceConfigDir: string | undefined,
  targetConfigDir: string,
): string {
  const normSrc = (sourceConfigDir ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const normDst = targetConfigDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normSrc || !normDst || normSrc === normDst) return logicalPath;
  if (logicalPath.startsWith(`${normSrc}/`)) {
    return `${normDst}/${logicalPath.slice(normSrc.length + 1)}`;
  }
  return logicalPath;
}

export class SyncEngine {
  private readonly storage: VaultStorage;
  private readonly lockManager: LockManager;
  private readonly getSettings: () => AstralSyncSettings;
  private readonly getPending: () => PendingSyncState;
  private readonly getBaseManifest: () => SyncManifest | null;
  private readonly setBaseManifest: (m: SyncManifest | null) => void;
  private readonly persistState: () => Promise<void>;
  private readonly onStatusChange?: (status: SyncStatus, message?: string) => void;
  private readonly nowFn: () => number;
  private readonly getConfigDir: () => string;
  private readonly packThresholdBytes: number;
  private readonly packTargetBytes: number;
  private readonly packMaxBytes: number;

  private primaryProvider: SyncProvider | null = null;
  private secondaryProvider: SyncProvider | null = null;
  private scanCache = new Map<string, { size: number; mtime: number; snapshot: LocalFileSnapshot }>();
  private syncDek: Uint8Array | null = null;
  private syncVaultHeader: SyncVaultHeader | null = null;
  private startupMode: StartupMode = "edit";
  private status: SyncStatus = "local-only";
  private lastGitHubSyncAttemptMs = 0;

  constructor(opts: {
    storage: VaultStorage;
    lockManager: LockManager;
    getSettings: () => AstralSyncSettings;
    getPending: () => PendingSyncState;
    getBaseManifest: () => SyncManifest | null;
    setBaseManifest: (m: SyncManifest | null) => void;
    persistState: () => Promise<void>;
    onStatusChange?: (status: SyncStatus, message?: string) => void;
    nowFn?: () => number;
    getConfigDir: () => string;
    packThresholdBytes?: number;
    packTargetBytes?: number;
    packMaxBytes?: number;
  }) {
    this.storage = opts.storage;
    this.lockManager = opts.lockManager;
    this.getSettings = opts.getSettings;
    this.getPending = opts.getPending;
    this.getBaseManifest = opts.getBaseManifest;
    this.setBaseManifest = opts.setBaseManifest;
    this.persistState = opts.persistState;
    this.onStatusChange = opts.onStatusChange;
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.getConfigDir = opts.getConfigDir;
    this.packThresholdBytes = opts.packThresholdBytes ?? SMALL_FILE_PACK_THRESHOLD_BYTES;
    this.packTargetBytes = opts.packTargetBytes ?? PACK_TARGET_BYTES;
    this.packMaxBytes = opts.packMaxBytes ?? PACK_MAX_BYTES;
  }

  setProviders(primary: SyncProvider | null, secondary: SyncProvider | null): void {
    this.primaryProvider = primary;
    this.secondaryProvider = secondary;
    this.refreshIdleStatus();
  }

  getPrimaryProvider(): SyncProvider | null {
    return this.primaryProvider;
  }

  getSecondaryProvider(): SyncProvider | null {
    return this.secondaryProvider;
  }

  setStartupMode(mode: StartupMode): void {
    this.startupMode = mode;
    if (mode === "read-only") {
      this.setStatus("read-only", "Read-only mode: no network, sync, or edits.");
    } else {
      this.refreshIdleStatus();
    }
  }

  getStartupMode(): StartupMode {
    return this.startupMode;
  }

  getStatus(): SyncStatus {
    return this.status;
  }

  private setStatus(status: SyncStatus, message?: string): void {
    this.status = status;
    this.onStatusChange?.(status, message);
  }

  hasSyncKey(): boolean {
    return this.syncDek !== null;
  }

  clearSyncKey(): void {
    if (this.syncDek) {
      zeroBytes(this.syncDek);
      this.syncDek = null;
    }
  }

  async initializeOrUnlockSyncKey(
    syncPassword: string,
    providerOverride?: SyncProvider,
  ): Promise<void> {
    this.assertNetworkAllowed();
    const provider = providerOverride ?? this.primaryProvider;
    const settings = this.getSettings();
    let existingHeader: SyncVaultHeader | null = null;
    if (provider && provider.isConfigured()) {
      existingHeader = await provider.readVaultHeader();
    }
    if (existingHeader) {
      const dek = await unlockSyncVaultHeader(existingHeader, syncPassword);
      this.clearSyncKey();
      this.syncVaultHeader = existingHeader;
      this.syncDek = dek;
    } else {
      const created = await createSyncVaultHeader(
        syncPassword,
        settings.kdf.opsLimit,
        settings.kdf.memLimit,
      );
      this.clearSyncKey();
      this.syncVaultHeader = created.vaultHeader;
      this.syncDek = created.syncDek;
    }
  }

  /** Allows tests or session restores to attach an already-derived sync header & key. */
  setSyncSession(vaultHeader: SyncVaultHeader, syncDek: Uint8Array): void {
    this.clearSyncKey();
    this.syncVaultHeader = vaultHeader;
    this.syncDek = new Uint8Array(syncDek);
  }

  getSyncVaultHeader(): SyncVaultHeader | null {
    return this.syncVaultHeader;
  }

  private assertNetworkAllowed(): void {
    if (this.startupMode === "read-only") {
      throw new Error("Blocked: Read-only mode disables all network and sync operations.");
    }
  }

  private assertWriteAllowed(): void {
    if (this.startupMode === "read-only") {
      throw new Error("Blocked: Read-only mode disables local edits.");
    }
  }

  private refreshIdleStatus(): void {
    if (this.startupMode === "read-only") {
      this.setStatus("read-only");
      return;
    }
    if (!this.primaryProvider || !this.primaryProvider.isConfigured()) {
      this.setStatus("local-only");
      return;
    }
    const pending = this.getPending();
    if (pending.queuedConflicts.length > 0) {
      this.setStatus("conflict");
      return;
    }
    if (pending.pendingLocalChanges.length > 0) {
      this.setStatus("pending");
      return;
    }
    this.setStatus(this.getSettings().lastSyncedRevisionId ? "synced" : "local-only");
  }

  private getMaxEncryptBytes(): number {
    return resolveMaxEncryptBytes(this.getSettings().maxEncryptFileMiB);
  }

  private async yieldUi(): Promise<void> {
    if (typeof window !== "undefined") {
      await new Promise((r) => window.setTimeout(r, 0));
    }
  }

  private shouldIncludeConfigDir(): boolean {
    return this.getSettings().syncVaultConfig !== false;
  }

  invalidateScanCache(logicalPath?: string): void {
    if (logicalPath) {
      this.scanCache.delete(logicalPath);
    } else {
      this.scanCache.clear();
    }
  }

  /**
   * Clears sync revision/base state when switching the primary provider so a stale
   * manifest from the old remote cannot trigger phantom deletions or conflicts.
   */
  resetSyncBaseline(): void {
    const settings = this.getSettings();
    const pending = this.getPending();
    this.setBaseManifest(null);
    this.scanCache.clear();
    settings.lastSyncedRevisionId = null;
    settings.lastPushedRevisionId = null;
    settings.lastSyncedAt = null;
    settings.lastSyncedByDevice = null;
    settings.lastSyncedByDeviceId = null;
    settings.lastRemoteHeadRefSha = null;
    pending.queuedConflicts = [];
    pending.pendingLocalChanges = [];
    pending.lastError = null;
    this.refreshIdleStatus();
  }

  async scanLocalFiles(
    onProgress?: (done: number, total: number) => void,
    opts?: { skipOversizedBytes?: number; outSkipped?: SkippedLargeFile[] },
  ): Promise<Record<string, LocalFileSnapshot>> {
    const includeConfig = this.shouldIncludeConfigDir();
    const all = await this.storage.listVaultFiles({ includeConfigDir: includeConfig });
    const configDir = this.getConfigDir();
    const paths = all.filter((logicalPath) => !shouldIgnoreVaultPath(logicalPath, configDir, includeConfig));
    const activeSet = new Set(paths);
    for (const cachedPath of this.scanCache.keys()) {
      if (!activeSet.has(cachedPath)) this.scanCache.delete(cachedPath);
    }

    const out: Record<string, LocalFileSnapshot> = {};
    let diskReads = 0;
    for (let i = 0; i < paths.length; i++) {
      const logicalPath = paths[i];
      let stat: { size: number; mtime: number } | null = null;
      if (this.storage.getFileStat) {
        stat = await this.storage.getFileStat(logicalPath);
        if (stat && opts?.skipOversizedBytes && stat.size > opts.skipOversizedBytes) {
          opts.outSkipped?.push({ path: logicalPath, sizeBytes: stat.size, operation: "push" });
          if (onProgress && (i === 0 || (i + 1) % 25 === 0 || i + 1 === paths.length)) {
            onProgress(i + 1, paths.length);
            await this.yieldUi();
          }
          continue;
        }
        if (stat && stat.mtime > 0) {
          const cached = this.scanCache.get(logicalPath);
          if (cached && cached.size === stat.size && cached.mtime === stat.mtime) {
            out[logicalPath] = cached.snapshot;
            if (onProgress && (i === 0 || (i + 1) % 50 === 0 || i + 1 === paths.length)) {
              onProgress(i + 1, paths.length);
              await this.yieldUi();
            }
            continue;
          }
        }
      } else if (opts?.skipOversizedBytes && this.storage.getFileSize) {
        const sz = await this.storage.getFileSize(logicalPath);
        if (sz > opts.skipOversizedBytes) {
          opts.outSkipped?.push({ path: logicalPath, sizeBytes: sz, operation: "push" });
          if (onProgress && (i === 0 || (i + 1) % 10 === 0 || i + 1 === paths.length)) {
            onProgress(i + 1, paths.length);
            await this.yieldUi();
          }
          continue;
        }
      }

      const bytes = await this.storage.readBytes(logicalPath);
      diskReads++;
      const hash = await blake2b256Hex(bytes);
      const det = detectLockStateFromBytes(logicalPath, bytes);
      const snapshot: LocalFileSnapshot = {
        logicalPath,
        contentHash: hash,
        plainSize: bytes.length,
        lockState: det.lockState,
        ...(det.scopeId ? { lockScopeId: det.scopeId } : {}),
      };
      out[logicalPath] = snapshot;
      if (stat && stat.mtime > 0) {
        this.scanCache.set(logicalPath, { size: stat.size, mtime: stat.mtime, snapshot });
      }
      if (onProgress && (i === 0 || diskReads % 10 === 0 || i + 1 === paths.length)) {
        onProgress(i + 1, paths.length);
        await this.yieldUi();
      }
    }
    return out;
  }

  private isEncryptedSync(): boolean {
    return this.getSettings().encryptedBackup !== false;
  }

  private async decryptManifestBytes(bytes: Uint8Array): Promise<SyncManifest> {
    if (!hasEnvelopeMagic(bytes)) {
      return JSON.parse(utf8Decode(bytes)) as SyncManifest;
    }
    if (!this.syncDek) {
      throw new Error("Master password required to decrypt the remote file list.");
    }
    const { plaintext } = await decryptEnvelopeWithDek(
      bytes,
      this.syncDek,
      "sync-manifest",
    );
    try {
      return JSON.parse(utf8Decode(plaintext)) as SyncManifest;
    } finally {
      zeroBytes(plaintext);
    }
  }

  private async encryptManifestBytes(manifest: SyncManifest): Promise<Uint8Array> {
    if (!this.isEncryptedSync()) {
      return utf8Encode(JSON.stringify(manifest));
    }
    if (!this.syncDek || !this.syncVaultHeader) {
      throw new Error("Sync key is not initialized.");
    }
    const pt = utf8Encode(JSON.stringify(manifest));
    try {
      return await encryptEnvelope({
        purpose: "sync-manifest",
        scopeId: this.syncVaultHeader.scopeId,
        scopeType: "sync",
        dek: this.syncDek,
        plaintext: pt,
      });
    } finally {
      zeroBytes(pt);
    }
  }

  private async encryptBlobBytes(rawLocalBytes: Uint8Array): Promise<Uint8Array> {
    if (!this.isEncryptedSync()) {
      // Unencrypted backup mode: upload raw bytes (explicitly LOCKED notes remain ASENC ciphertext on disk).
      return rawLocalBytes;
    }
    if (!this.syncDek || !this.syncVaultHeader) {
      throw new Error("Sync key is not initialized.");
    }
    // Raw local bytes may already be a `lock-payload` envelope; wrapping it
    // directly gives locked items a second authenticated encryption layer
    // without requiring item unlocking!
    return encryptEnvelope({
      purpose: "sync-blob",
      scopeId: this.syncVaultHeader.scopeId,
      scopeType: "sync",
      dek: this.syncDek,
      plaintext: rawLocalBytes,
    });
  }

  async decryptRemoteBlob(remoteBytes: Uint8Array): Promise<Uint8Array> {
    return this.decryptBlobBytes(remoteBytes);
  }

  /**
   * Downloads and decrypts one logical file entry from the primary provider.
   * Supports both individual encrypted blobs and entries packed inside encrypted
   * ASPK multi-file blocks, verifying byte length and BLAKE2b-256 hash when present.
   */
  async downloadAndDecryptEntry(
    entry: SyncFileEntry,
    refSha?: string,
    packCache?: Map<string, Uint8Array>,
  ): Promise<{ fileBytes: Uint8Array; rawRemoteBlob?: Uint8Array }> {
    const provider = this.primaryProvider;
    if (!provider) throw new Error("No primary provider configured.");

    // Multi-block split file (> 7 MiB sliced into <= 7 MiB encrypted segments).
    if (entry.segments && entry.segments.length > 0) {
      const parts: Uint8Array[] = [];
      let totalLen = 0;
      try {
        for (const seg of entry.segments) {
          const rawSegBlob = await provider.downloadBlob(seg.remoteObjectId, refSha);
          const decSeg = await this.decryptBlobBytes(rawSegBlob);
          try {
            if (seg.offset < 0 || seg.length < 0 || seg.offset + seg.length > decSeg.length) {
              throw new Error(`Invalid segment bounds for "${entry.logicalPath}"`);
            }
            const slice = new Uint8Array(decSeg.subarray(seg.offset, seg.offset + seg.length));
            parts.push(slice);
            totalLen += slice.length;
          } finally {
            zeroBytes(decSeg);
          }
        }
        if (totalLen !== entry.plainSize) {
          throw new Error(
            `Segment length mismatch for "${entry.logicalPath}" (expected ${entry.plainSize}, got ${totalLen})`,
          );
        }
        const combined = concatBytes(...parts);
        await this.verifyEntryHash(combined, entry);
        return { fileBytes: combined };
      } finally {
        for (const p of parts) zeroBytes(p);
      }
    }

    const isPacked = entry.packOffset !== undefined;
    if (isPacked && packCache) {
      const cached = packCache.get(entry.remoteObjectId);
      if (cached) {
        const extracted = extractFileFromPack(
          cached,
          entry.logicalPath,
          entry.plainSize,
          entry.packOffset,
        );
        await this.verifyEntryHash(extracted, entry);
        return { fileBytes: extracted };
      }
    }

    const remoteRawBlob = await provider.downloadBlob(entry.remoteObjectId, refSha);
    const decrypted = await this.decryptBlobBytes(remoteRawBlob);

    if (isPacked) {
      try {
        if (packCache) {
          packCache.set(entry.remoteObjectId, decrypted);
        }
        const extracted = extractFileFromPack(
          decrypted,
          entry.logicalPath,
          entry.plainSize,
          entry.packOffset,
        );
        await this.verifyEntryHash(extracted, entry);
        return { fileBytes: extracted };
      } catch (err) {
        if (!packCache) zeroBytes(decrypted);
        throw err;
      } finally {
        if (!packCache) zeroBytes(decrypted);
      }
    }

    await this.verifyEntryHash(decrypted, entry);
    return { fileBytes: decrypted, rawRemoteBlob: remoteRawBlob };
  }

  private async verifyEntryHash(bytes: Uint8Array, entry: SyncFileEntry): Promise<void> {
    if (!/^[0-9a-f]{64}$/i.test(entry.contentHash)) return;
    const actual = await blake2b256Hex(bytes);
    if (actual !== entry.contentHash.toLowerCase()) {
      throw new Error(
        `Integrity check failed for "${entry.logicalPath}" (BLAKE2b-256 mismatch). Remote data may be corrupted.`,
      );
    }
  }

  private async saveEntryBaseSnapshot(
    entry: SyncFileEntry,
    fileBytes: Uint8Array,
    rawRemoteBlob?: Uint8Array,
  ): Promise<void> {
    // Only Markdown notes need base snapshots for 3-way text merge; skipping binary
    // files avoids doubling local disk usage and CPU encryption time.
    if (!isMarkdownPath(entry.logicalPath)) return;
    if (entry.packOffset !== undefined || (entry.segments && entry.segments.length > 0) || !rawRemoteBlob) {
      const singleEnc = await this.encryptBlobBytes(fileBytes);
      await this.storage.saveEncryptedBaseSnapshot(entry.contentHash, singleEnc);
      return;
    }
    await this.storage.saveEncryptedBaseSnapshot(entry.contentHash, rawRemoteBlob);
  }

  private async buildAndEncryptSmallFilePacks(opts: {
    items: Array<{ logicalPath: string; snap: LocalFileSnapshot }>;
    newBlobs: Record<string, Uint8Array>;
    retainedObjectIds: Set<string>;
    manifestFiles: Record<string, SyncFileEntry>;
    saveBaseSnapshots: boolean;
    onPackProgress?: (packIndex: number, totalPacksEstimate: number, fileCount: number) => void;
  }): Promise<void> {
    if (opts.items.length === 0) return;

    const sorted = [...opts.items].sort((a, b) => a.logicalPath.localeCompare(b.logicalPath));
    const batches: Array<Array<{ logicalPath: string; snap: LocalFileSnapshot }>> = [];
    let currentBatch: Array<{ logicalPath: string; snap: LocalFileSnapshot }> = [];
    let currentSize = PACK_HEADER_BYTES;

    for (const item of sorted) {
      const entrySize = estimatePackedEntrySize(item.logicalPath, item.snap.plainSize);
      if (
        currentBatch.length > 0 &&
        (currentSize + entrySize > this.packMaxBytes || currentSize >= this.packTargetBytes)
      ) {
        batches.push(currentBatch);
        currentBatch = [];
        currentSize = PACK_HEADER_BYTES;
      }
      currentBatch.push(item);
      currentSize += entrySize;
    }
    if (currentBatch.length > 0) batches.push(currentBatch);

    for (let bi = 0; bi < batches.length; bi++) {
      const batch = batches[bi];
      opts.onPackProgress?.(bi + 1, batches.length, batch.length);
      await this.yieldUi();

      const packInputs: PackInputEntry[] = [];
      const snapByPath = new Map<string, LocalFileSnapshot>();
      for (const item of batch) {
        const rawBytes = await this.storage.readBytes(item.logicalPath);
        if (opts.saveBaseSnapshots && isMarkdownPath(item.logicalPath)) {
          const singleEnc = await this.encryptBlobBytes(rawBytes);
          await this.storage.saveEncryptedBaseSnapshot(item.snap.contentHash, singleEnc);
        }
        packInputs.push({ logicalPath: item.logicalPath, data: rawBytes });
        snapByPath.set(item.logicalPath, item.snap);
      }

      const { packBytes, locations } = buildPack(packInputs);
      let encPack: Uint8Array;
      try {
        encPack = await this.encryptBlobBytes(packBytes);
      } finally {
        zeroBytes(packBytes);
        for (const p of packInputs) zeroBytes(p.data);
      }

      const remoteObjectId = `obj/${await randomIdHex(16)}.asb`;
      opts.newBlobs[remoteObjectId] = encPack;
      opts.retainedObjectIds.add(remoteObjectId);

      for (const [logicalPath, loc] of locations.entries()) {
        const snap = snapByPath.get(logicalPath)!;
        opts.manifestFiles[logicalPath] = {
          logicalPath,
          remoteObjectId,
          contentHash: snap.contentHash,
          plainSize: snap.plainSize,
          lockState: snap.lockState,
          ...(snap.lockScopeId ? { lockScopeId: snap.lockScopeId } : {}),
          packOffset: loc.packOffset,
          packLength: loc.packLength,
        };
      }
    }
  }

  private async encryptLargeFileIntoSegments(
    logicalPath: string,
    snap: LocalFileSnapshot,
    rawBytes: Uint8Array,
    newBlobs: Record<string, Uint8Array>,
    retainedObjectIds: Set<string>,
  ): Promise<SyncFileEntry> {
    const partSize = Math.max(1, this.packTargetBytes);
    const segments: SyncFileSegment[] = [];
    for (let off = 0; off < rawBytes.byteLength; off += partSize) {
      const end = Math.min(rawBytes.byteLength, off + partSize);
      const slice = rawBytes.subarray(off, end);
      const encSeg = await this.encryptBlobBytes(slice);
      const segId = `obj/${await randomIdHex(16)}.asb`;
      newBlobs[segId] = encSeg;
      retainedObjectIds.add(segId);
      segments.push({ remoteObjectId: segId, offset: 0, length: slice.byteLength });
      await this.yieldUi();
    }
    return {
      logicalPath,
      remoteObjectId: segments[0].remoteObjectId,
      contentHash: snap.contentHash,
      plainSize: snap.plainSize,
      lockState: snap.lockState,
      ...(snap.lockScopeId ? { lockScopeId: snap.lockScopeId } : {}),
      segments,
    };
  }

  private async decryptBlobBytes(remoteBytes: Uint8Array): Promise<Uint8Array> {
    if (!this.isEncryptedSync() && !hasEnvelopeMagic(remoteBytes)) {
      return remoteBytes;
    }
    if (hasEnvelopeMagic(remoteBytes) && !this.isEncryptedSync()) {
      // Check if it's a lock-payload (not a sync-blob) -> leave encrypted as-is!
      return remoteBytes;
    }
    if (!this.syncDek) {
      throw new Error("Sync key is locked. Enter your sync password first.");
    }
    const { plaintext } = await decryptEnvelopeWithDek(
      remoteBytes,
      this.syncDek,
      "sync-blob",
    );
    return plaintext;
  }

  private async readRemoteManifest(
    provider: SyncProvider,
  ): Promise<{ headRefSha: string | null; manifest: SyncManifest | null }> {
    const head = await provider.getRemoteHead();
    if (!head.exists) {
      return { headRefSha: null, manifest: null };
    }
    const manifestBytes = await provider.readLatestManifest();
    if (!manifestBytes) {
      return { headRefSha: head.headRefSha, manifest: null };
    }
    const manifest = await this.decryptManifestBytes(manifestBytes);
    if (manifest.keyring) {
      this.lockManager.mergeRemoteKeyring(manifest.keyring);
    }
    return { headRefSha: head.headRefSha, manifest };
  }

  async checkRemoteAtRef(
    refSha: string,
    onProgress?: (pct: number, step: string) => void,
  ): Promise<PullCheckResult> {
    this.assertNetworkAllowed();
    const provider = this.primaryProvider;
    if (!provider || !provider.isConfigured()) {
      throw new Error("No primary sync provider configured.");
    }
    if (!provider.readManifestAtRef) {
      throw new Error(`${provider.displayName} does not support pulling a specific commit.`);
    }
    onProgress?.(20, `Loading commit ${refSha.slice(0, 7)}...`);
    const manifestBytes = await provider.readManifestAtRef(refSha);
    if (!manifestBytes) {
      throw new Error(`No AstralSync manifest found at commit ${refSha.slice(0, 7)}.`);
    }
    const remoteManifest = await this.decryptManifestBytes(manifestBytes);
    if (remoteManifest.keyring) {
      this.lockManager.mergeRemoteKeyring(remoteManifest.keyring);
    }
    onProgress?.(65, "Scanning local files...");
    const localFiles = await this.scanLocalFiles();
    const settings = this.getSettings();
    const diffRows = computeDiffRows({
      baseManifest: null,
      localFiles,
      remoteManifest,
      localDeviceId: settings.device.deviceId,
      localDeviceName: settings.device.deviceName,
    });
    onProgress?.(100, `Commit ${refSha.slice(0, 7)}: ${diffRows.length} difference(s)`);
    return {
      status: diffRows.length > 0 ? "pending" : "synced",
      revisionCheck: {
        kind: "other-device-or-unknown",
        message: `Recovering from commit ${refSha.slice(0, 7)} (${remoteManifest.syncedAt})`,
        syncedBy: remoteManifest.deviceName,
        syncedAt: remoteManifest.syncedAt,
      },
      remoteManifest,
      remoteHeadRefSha: refSha,
      diffRows,
      hasDifferences: diffRows.length > 0,
    };
  }

  /**
   * Pull check: inspects remote revision/device, computes difference rows,
   * never modifies local files silently!
   */
  async checkRemote(
    onProgress?: (pct: number, step: string) => void,
  ): Promise<PullCheckResult> {
    this.assertNetworkAllowed();
    const provider = this.primaryProvider;
    if (!provider || !provider.isConfigured()) {
      this.setStatus("local-only", "No primary sync provider configured.");
      return {
        status: "local-only",
        revisionCheck: { kind: "initial", message: "Local-only mode." },
        remoteManifest: null,
        remoteHeadRefSha: null,
        diffRows: [],
        hasDifferences: false,
      };
    }

    const settings = this.getSettings();
    const pending = this.getPending();
    onProgress?.(10, `Checking ${provider.displayName}...`);
    this.setStatus("syncing", `Checking ${provider.displayName}...`);

    try {
      onProgress?.(35, "Reading remote file list...");
      const { headRefSha, manifest: remoteManifest } = await this.readRemoteManifest(provider);
      onProgress?.(65, "Scanning local files...");
      const localFiles = await this.scanLocalFiles(
        (done, total) => {
          onProgress?.(65 + Math.round((done / Math.max(1, total)) * 20), `Scanning ${done}/${total}...`);
        },
        this.isEncryptedSync() ? { skipOversizedBytes: this.getMaxEncryptBytes() } : undefined,
      );
      onProgress?.(85, "Comparing changes...");
      const revisionCheck = evaluateRemoteRevision(remoteManifest, settings);
      const effectiveBase = remoteManifest ? this.getBaseManifest() : null;

      let diffRows: DiffRow[];
      if (!remoteManifest) {
        // Empty remote: local files are unpushed additions, never conflicts or remote deletions.
        diffRows = computeDiffRows({
          baseManifest: null,
          localFiles,
          remoteManifest: null,
          localDeviceId: settings.device.deviceId,
          localDeviceName: settings.device.deviceName,
        });
        pending.pendingLocalChanges = diffRows;
        pending.queuedConflicts = [];
      } else if (revisionCheck.kind === "same-device-match") {
        // Show NO remote difference; unsynced local edits still show as pending!
        const localOnlyRows = computeDiffRows({
          baseManifest: effectiveBase,
          localFiles,
          remoteManifest,
          localDeviceId: settings.device.deviceId,
          localDeviceName: settings.device.deviceName,
        });
        pending.pendingLocalChanges = localOnlyRows;
        diffRows = [];
      } else {
        diffRows = computeDiffRows({
          baseManifest: effectiveBase,
          localFiles,
          remoteManifest,
          localDeviceId: settings.device.deviceId,
          localDeviceName: settings.device.deviceName,
        });
        pending.pendingLocalChanges = diffRows.filter(
          (r) => r.remoteStatus === "unchanged" || r.remoteStatus === "absent",
        );
      }

      pending.lastError = null;
      pending.lastAttemptAt = new Date(this.nowFn()).toISOString();
      await this.persistState();

      const hasConflicts = diffRows.some((r) => r.changeType === "conflict");
      const finalStatus: SyncStatus = hasConflicts
        ? "conflict"
        : diffRows.length > 0 || pending.pendingLocalChanges.length > 0
          ? "pending"
          : "synced";
      this.setStatus(finalStatus, revisionCheck.message);
      onProgress?.(100, diffRows.length > 0 ? `${diffRows.length} difference(s) found` : "Up to date");

      return {
        status: finalStatus,
        revisionCheck,
        remoteManifest,
        remoteHeadRefSha: headRefSha,
        diffRows,
        hasDifferences: diffRows.length > 0,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pending.lastError = msg;
      if (err instanceof RateLimitError) {
        pending.rateLimitedUntil = err.retryAtMs;
      }
      await this.persistState();
      this.setStatus("error", msg);
      throw err;
    }
  }

  /**
   * Automatic Google Drive sync step (when primary & in Edit mode & unpaused):
   * applies ONLY non-conflicting, non-destructive remote additions/edits,
   * backs up before applying, records them, and queues conflicts for review.
   */
  async runAutoDrivePullStep(opts?: { shouldAbort?: () => boolean }): Promise<{
    autoApplied: string[];
    queuedConflicts: DiffRow[];
  }> {
    this.assertNetworkAllowed();
    const settings = this.getSettings();
    const pending = this.getPending();
    if (settings.paused || this.startupMode !== "edit") {
      return { autoApplied: [], queuedConflicts: pending.queuedConflicts };
    }
    const provider = this.primaryProvider;
    if (!provider || (provider.id !== "gdrive" && provider.id !== "memory")) {
      return { autoApplied: [], queuedConflicts: pending.queuedConflicts };
    }

    const head = await provider.getRemoteHead();
    if (!head.exists) {
      if (pending.queuedConflicts.length > 0) {
        pending.queuedConflicts = [];
        await this.persistState();
      }
      return { autoApplied: [], queuedConflicts: [] };
    }
    const existingBase = this.getBaseManifest();
    if (
      existingBase &&
      settings.lastRemoteHeadRefSha &&
      head.headRefSha === settings.lastRemoteHeadRefSha
    ) {
      return { autoApplied: [], queuedConflicts: pending.queuedConflicts };
    }

    const check = await this.checkRemote();
    const autoApplied: string[] = [];
    const queued: DiffRow[] = [];

    if (!check.remoteManifest) {
      pending.queuedConflicts = [];
      await this.persistState();
      return { autoApplied, queuedConflicts: queued };
    }

    const baseManifest = this.getBaseManifest();
    const nextBaseFiles: Record<string, SyncFileEntry> = {
      ...(baseManifest?.files ?? {}),
    };
    const packCache = new Map<string, Uint8Array>();

    try {
      for (const row of check.diffRows) {
        // Stop writing remote files once the vault is locked; retried next cycle.
        if (opts?.shouldAbort?.()) break;
        // Local-only files (not present on remote yet) are unpushed additions, NEVER conflicts!
        if (!row.remoteEntry || row.remoteStatus === "absent") {
          continue;
        }
        const isSafeRemoteChange =
          (row.changeType === "added" || row.changeType === "edited") &&
          (row.localStatus === "absent" || row.localStatus === "unchanged") &&
          !row.requiresConfirmation;

        if (!isSafeRemoteChange) {
          queued.push(row);
          continue;
        }

        const { fileBytes: localBytes, rawRemoteBlob } = await this.downloadAndDecryptEntry(
          row.remoteEntry,
          undefined,
          packCache,
        );
        let backupPath = "";
        if (await this.storage.exists(row.logicalPath)) {
          backupPath = await this.storage.backupFile(row.logicalPath, "auto-drive");
        }
        await this.storage.writeBytes(row.logicalPath, localBytes);
        this.invalidateScanCache(row.logicalPath);
        // Save individual encrypted base snapshot for future 3-way merges
        await this.saveEntryBaseSnapshot(row.remoteEntry, localBytes, rawRemoteBlob);
        nextBaseFiles[row.logicalPath] = row.remoteEntry;
        autoApplied.push(row.logicalPath);
        pending.lastAutoApplied.unshift({
          logicalPath: row.logicalPath,
          changeType: row.changeType,
          appliedAt: new Date(this.nowFn()).toISOString(),
          backupPath,
        });
      }
    } finally {
      for (const buf of packCache.values()) zeroBytes(buf);
      packCache.clear();
    }

    pending.lastAutoApplied = pending.lastAutoApplied.slice(0, 100);
    pending.queuedConflicts = queued;

    if (autoApplied.length > 0) {
      this.setBaseManifest({
        ...check.remoteManifest,
        files: nextBaseFiles,
      });
    }
    await this.persistState();
    this.setStatus(queued.length > 0 ? "conflict" : "synced");
    return { autoApplied, queuedConflicts: queued };
  }

  async resolveDiffRow(opts: ResolveActionOptions): Promise<ResolveActionResult> {
    this.assertWriteAllowed();
    const { row, action, remoteManifest } = opts;
    const settings = this.getSettings();
    const baseManifest = this.getBaseManifest();
    const nextBaseFiles: Record<string, SyncFileEntry> = {
      ...(baseManifest?.files ?? {}),
    };

    if (action === "keep-local") {
      return {
        applied: true,
        message: `Kept local version of "${row.logicalPath}". Push to share it.`,
      };
    }

    if (action === "use-remote") {
      if (row.requiresConfirmation && !opts.confirmedDestructive) {
        return {
          applied: false,
          needsConfirmation: true,
          confirmationReason: row.confirmationReason,
          message: `Confirmation required for ${row.confirmationReason} on "${row.logicalPath}".`,
        };
      }
      let backupPath = "";
      if (await this.storage.exists(row.logicalPath)) {
        backupPath = await this.storage.backupFile(row.logicalPath, "use-remote");
      }
      if (!row.remoteEntry) {
        if (await this.storage.exists(row.logicalPath)) {
          await this.storage.deleteFile(row.logicalPath);
        }
        delete nextBaseFiles[row.logicalPath];
      } else {
        const { fileBytes: bytes, rawRemoteBlob } = await this.downloadAndDecryptEntry(
          row.remoteEntry,
          opts.refSha,
        );
        await this.storage.writeBytes(row.logicalPath, bytes);
        await this.saveEntryBaseSnapshot(row.remoteEntry, bytes, rawRemoteBlob);
        if (row.previousPath && row.previousPath !== row.logicalPath) {
          if (await this.storage.exists(row.previousPath)) {
            await this.storage.backupFile(row.previousPath, "rename-move");
            await this.storage.deleteFile(row.previousPath);
          }
          delete nextBaseFiles[row.previousPath];
        }
        nextBaseFiles[row.logicalPath] = row.remoteEntry;
      }
      this.setBaseManifest({
        ...(baseManifest ?? remoteManifest),
        files: nextBaseFiles,
      });
      await this.persistState();
      return {
        applied: true,
        backupPath,
        message: `Applied remote version of "${row.logicalPath}".`,
      };
    }

    if (action === "keep-both") {
      if (!row.remoteEntry) {
        return { applied: true, message: "Remote deleted the file; kept local copy." };
      }
      const { fileBytes: bytes } = await this.downloadAndDecryptEntry(
        row.remoteEntry,
        opts.refSha,
      );
      const copyPath = buildConflictCopyPath(
        row.logicalPath,
        remoteManifest.deviceName,
        remoteManifest.revisionId,
      );
      await this.storage.writeBytes(copyPath, bytes);
      return {
        applied: true,
        conflictCopyPath: copyPath,
        message: `Kept both copies: saved remote version to "${copyPath}".`,
      };
    }

    // 3-way merge
    if (!row.remoteEntry) {
      return {
        applied: false,
        message: "Cannot text-merge against a deleted remote file. Choose Keep Local or Use Remote.",
      };
    }
    const { fileBytes: remoteDiskBytes } = await this.downloadAndDecryptEntry(
      row.remoteEntry,
      opts.refSha,
    );
    const localDiskBytes = await this.storage.readBytes(row.logicalPath);

    const localDet = detectLockStateFromBytes(row.logicalPath, localDiskBytes);
    const remoteDet = detectLockStateFromBytes(row.logicalPath, remoteDiskBytes);

    if (localDet.lockState === "locked" || remoteDet.lockState === "locked") {
      if (
        (localDet.scopeId && !this.lockManager.isScopeUnlocked(localDet.scopeId)) ||
        (remoteDet.scopeId && !this.lockManager.isScopeUnlocked(remoteDet.scopeId))
      ) {
        return {
          applied: false,
          needsUnlock: true,
          message:
            "Locked conflict: unlock first to merge in memory. Both versions left untouched.",
        };
      }
    }

    if (!isMarkdownPath(row.logicalPath)) {
      const copyPath = buildConflictCopyPath(
        row.logicalPath,
        remoteManifest.deviceName,
        remoteManifest.revisionId,
      );
      await this.storage.writeBytes(copyPath, remoteDiskBytes);
      return {
        applied: false,
        conflictCopyPath: copyPath,
        hadMergeConflict: true,
        message: `Binary attachment cannot be text-merged. Kept both copies safely: "${copyPath}".`,
      };
    }

    const backupPath = await this.storage.backupFile(row.logicalPath, "merge", localDiskBytes);

    let localPlainBytes: Uint8Array;
    let remotePlainBytes: Uint8Array;
    let basePlainBytes: Uint8Array = new Uint8Array(0);
    try {
      const localDec = await this.lockManager.decryptFileBytesInMemory(
        row.logicalPath,
        localDiskBytes,
      );
      const remoteDec = await this.lockManager.decryptFileBytesInMemory(
        row.logicalPath,
        remoteDiskBytes,
      );
      localPlainBytes = localDec.plaintext;
      remotePlainBytes = remoteDec.plaintext;

      if (row.baseEntry) {
        const encBase = await this.storage.readEncryptedBaseSnapshot(row.baseEntry.contentHash);
        if (encBase) {
          const baseDisk = await this.decryptBlobBytes(encBase);
          const baseDec = await this.lockManager.decryptFileBytesInMemory(
            row.logicalPath,
            baseDisk,
          );
          basePlainBytes = baseDec.plaintext;
        }
      }

      const mergeResult = threeWayMerge(
        utf8Decode(basePlainBytes),
        utf8Decode(localPlainBytes),
        utf8Decode(remotePlainBytes),
        {
          localLabel: settings.device.deviceName,
          remoteLabel: remoteManifest.deviceName,
        },
      );

      if (mergeResult.hasConflict) {
        // Section 7: If edits overlap or merging fails, keep both copies!
        const copyPath = buildConflictCopyPath(
          row.logicalPath,
          remoteManifest.deviceName,
          remoteManifest.revisionId,
        );
        await this.storage.writeBytes(copyPath, remoteDiskBytes);
        return {
          applied: false,
          backupPath,
          conflictCopyPath: copyPath,
          hadMergeConflict: true,
          message: `Overlapping edits (${mergeResult.conflictCount} conflict region(s)). Kept both copies safely: "${copyPath}".`,
        };
      }

      const mergedPlainBytes = utf8Encode(mergeResult.mergedText);
      try {
        const outBytes =
          localDet.lockState === "locked" && localDet.scopeId
            ? await this.lockManager.encryptFileBytesForScope(
                row.logicalPath,
                mergedPlainBytes,
                localDet.scopeId,
              )
            : mergedPlainBytes;
        await this.storage.writeBytes(row.logicalPath, outBytes);
        this.invalidateScanCache(row.logicalPath);
      } finally {
        zeroBytes(mergedPlainBytes);
      }

      return {
        applied: true,
        backupPath,
        hadMergeConflict: false,
        message: `Cleanly merged "${row.logicalPath}"${localDet.lockState === "locked" ? " in memory and re-encrypted" : ""}.`,
      };
    } catch (err) {
      // Never lose either copy if decoding/merging fails (e.g., binary file).
      const copyPath = buildConflictCopyPath(
        row.logicalPath,
        remoteManifest.deviceName,
        remoteManifest.revisionId,
      );
      await this.storage.writeBytes(copyPath, remoteDiskBytes);
      return {
        applied: false,
        backupPath,
        conflictCopyPath: copyPath,
        hadMergeConflict: true,
        message: `Merge failed (${err instanceof Error ? err.message : String(err)}). Kept both copies safely: "${copyPath}".`,
      };
    } finally {
      if (localDet.lockState === "locked") zeroBytes(localPlainBytes!);
      if (remoteDet.lockState === "locked") zeroBytes(remotePlainBytes!);
      if (row.baseEntry) zeroBytes(basePlainBytes);
    }
  }

  /**
   * Commits current local vault snapshot to primary provider (two-way) and
   * optionally mirrors a one-way encrypted backup to secondary provider.
   * Respects GitHub 30-second cooldown and never unlocks locked files!
   */
  async pushLocal(opts?: {
    manual?: boolean;
    ignoreCooldown?: boolean;
    skipBackupToSecondary?: boolean;
    /** Set true ONLY after user reviewed remote differences in the diff table. */
    afterDiffReview?: boolean;
    /** Checked right before upload; return true to cancel (e.g. the vault got locked). */
    shouldAbort?: () => boolean;
    onProgress?: (pct: number, step: string) => void;
    /** Optional separate progress callback that starts fresh at 0% for secondary backup. */
    onSecondaryProgress?: (pct: number, step: string) => void;
  }): Promise<PushResult> {
    this.assertNetworkAllowed();
    const settings = this.getSettings();
    const pending = this.getPending();
    if (settings.paused && !opts?.manual) {
      return {
        pushed: false,
        revisionId: null,
        uploadedBlobCount: 0,
        secondaryBackedUp: false,
        skippedLargeFiles: [],
        reason: "Sync is paused.",
      };
    }
    const provider = this.primaryProvider;
    if (!provider || !provider.isConfigured()) {
      this.setStatus("local-only");
      return {
        pushed: false,
        revisionId: null,
        uploadedBlobCount: 0,
        secondaryBackedUp: false,
        skippedLargeFiles: [],
        reason: "No primary provider configured.",
      };
    }
    if (this.isEncryptedSync() && (!this.syncDek || !this.syncVaultHeader)) {
      throw new Error("Sync key is locked. Enter your master password first.");
    }

    // Enforce GitHub 30-second cooldown
    if (provider.id === "github" && !opts?.ignoreCooldown) {
      const cooldownMs = Math.max(30, settings.github.cooldownSeconds || 30) * 1000;
      const elapsed = this.nowFn() - this.lastGitHubSyncAttemptMs;
      if (this.lastGitHubSyncAttemptMs > 0 && elapsed < cooldownMs) {
        const waitSec = Math.ceil((cooldownMs - elapsed) / 1000);
        return {
          pushed: false,
          revisionId: null,
          uploadedBlobCount: 0,
          secondaryBackedUp: false,
          skippedLargeFiles: [],
          reason: `GitHub cooldown active: wait ${waitSec}s before syncing again.`,
        };
      }
      this.lastGitHubSyncAttemptMs = this.nowFn();
    }

    const onProgress = opts?.onProgress;
    onProgress?.(10, `Checking ${provider.displayName}...`);
    this.setStatus("syncing", `${provider.id === "github" ? "Pushing" : "Syncing"} to ${provider.displayName}...`);
    try {
      const encryptedSync = this.isEncryptedSync();
      const maxEncryptBytes = this.getMaxEncryptBytes();
      const skippedLargeFiles: SkippedLargeFile[] = [];
      const head = await provider.getRemoteHead();
      onProgress?.(12, "Scanning local files...");
      const baseManifest = this.getBaseManifest();
      const localFiles = await this.scanLocalFiles(
        (done, total) => {
          onProgress?.(12 + Math.round((done / Math.max(1, total)) * 16), `Scanning ${done}/${total}...`);
        },
        encryptedSync ? { skipOversizedBytes: maxEncryptBytes, outSkipped: skippedLargeFiles } : undefined,
      );

      const existingHeader = head.exists ? await provider.readVaultHeader() : null;
      // Never silently overwrite changes made by another device since our last sync/pull!
      if (head.exists && !opts?.afterDiffReview) {
        onProgress?.(28, "Checking remote revision...");
        const remoteManifestBytes = await provider.readLatestManifest();
        if (remoteManifestBytes) {
          const remoteManifest = await this.decryptManifestBytes(remoteManifestBytes);
          const check = evaluateRemoteRevision(remoteManifest, settings);
          if (check.kind === "other-device-or-unknown") {
            throw new LeaseConflictError(
              `Remote has unreviewed changes (${check.message}). Run Pull and review differences before pushing.`,
            );
          }
        }
      }
      const newBlobs: Record<string, Uint8Array> = {};
      const retainedObjectIds = new Set<string>();
      const manifestFiles: Record<string, SyncFileEntry> = {};

      const entries = Object.entries(localFiles);
      const total = Math.max(1, entries.length);
      let processed = 0;

      // Preserve any existing remote entry for oversized files skipped before reading.
      for (const sk of skippedLargeFiles) {
        const baseEntry = baseManifest?.files[sk.path];
        if (baseEntry) {
          manifestFiles[sk.path] = baseEntry;
          if (baseEntry.segments && baseEntry.segments.length > 0) {
            for (const seg of baseEntry.segments) retainedObjectIds.add(seg.remoteObjectId);
          } else {
            retainedObjectIds.add(baseEntry.remoteObjectId);
          }
        }
      }

      // Only upload NEW or CHANGED files! Unchanged files (including unchanged siblings
      // inside existing immutable ASPK pack blocks) keep pointing directly to their
      // existing remoteObjectId/packOffset/segments so a 1-file edit never re-uploads a
      // full 7 MiB block.
      const smallFilesToPack: Array<{ logicalPath: string; snap: LocalFileSnapshot }> = [];

      for (const [logicalPath, snap] of entries) {
        processed++;
        const pct = 30 + Math.round((processed / total) * 35);
        const baseEntry = baseManifest?.files[logicalPath];
        if (
          baseEntry &&
          baseEntry.contentHash === snap.contentHash &&
          baseEntry.plainSize === snap.plainSize &&
          baseEntry.lockState === snap.lockState &&
          baseEntry.lockScopeId === snap.lockScopeId
        ) {
          // Reuse unchanged encrypted remote object (standalone, segmented, or inside an existing pack block).
          manifestFiles[logicalPath] = baseEntry;
          if (baseEntry.segments && baseEntry.segments.length > 0) {
            for (const seg of baseEntry.segments) retainedObjectIds.add(seg.remoteObjectId);
          } else {
            retainedObjectIds.add(baseEntry.remoteObjectId);
          }
          onProgress?.(pct, `Unchanged ${processed}/${entries.length}`);
          continue;
        }

        if (encryptedSync && snap.plainSize <= this.packThresholdBytes) {
          smallFilesToPack.push({ logicalPath, snap });
          onProgress?.(pct, `Queued ${processed}/${entries.length}`);
          continue;
        }
        onProgress?.(pct, `Encrypting ${processed}/${entries.length}`);
        if (encryptedSync && snap.plainSize > maxEncryptBytes) {
          // Skip oversized file instead of failing the whole push or uploading plaintext!
          skippedLargeFiles.push({
            path: logicalPath,
            sizeBytes: snap.plainSize,
            operation: "push",
          });
          if (baseEntry) {
            // Preserve any existing remote entry so skipped local files aren't treated as deleted.
            manifestFiles[logicalPath] = baseEntry;
            if (baseEntry.segments && baseEntry.segments.length > 0) {
              for (const seg of baseEntry.segments) retainedObjectIds.add(seg.remoteObjectId);
            } else {
              retainedObjectIds.add(baseEntry.remoteObjectId);
            }
          }
          continue;
        }
        const rawBytes = await this.storage.readBytes(logicalPath);
        if (encryptedSync && rawBytes.byteLength > maxEncryptBytes) {
          skippedLargeFiles.push({
            path: logicalPath,
            sizeBytes: rawBytes.byteLength,
            operation: "push",
          });
          if (baseEntry) {
            manifestFiles[logicalPath] = baseEntry;
            if (baseEntry.segments && baseEntry.segments.length > 0) {
              for (const seg of baseEntry.segments) retainedObjectIds.add(seg.remoteObjectId);
            } else {
              retainedObjectIds.add(baseEntry.remoteObjectId);
            }
          }
          continue;
        }
        if (encryptedSync && rawBytes.byteLength > this.packTargetBytes) {
          manifestFiles[logicalPath] = await this.encryptLargeFileIntoSegments(
            logicalPath,
            snap,
            rawBytes,
            newBlobs,
            retainedObjectIds,
          );
          if (isMarkdownPath(logicalPath)) {
            await this.storage.saveEncryptedBaseSnapshot(
              snap.contentHash,
              await this.encryptBlobBytes(rawBytes),
            );
          }
          continue;
        }
        const encBlob = await this.encryptBlobBytes(rawBytes);
        // Opaque random remote object ID (zero filename/structure leakage!)
        const remoteObjectId = `obj/${await randomIdHex(16)}.asb`;
        newBlobs[remoteObjectId] = encBlob;
        retainedObjectIds.add(remoteObjectId);
        if (isMarkdownPath(logicalPath)) {
          await this.storage.saveEncryptedBaseSnapshot(snap.contentHash, encBlob);
        }
        manifestFiles[logicalPath] = {
          logicalPath,
          remoteObjectId,
          contentHash: snap.contentHash,
          plainSize: snap.plainSize,
          lockState: snap.lockState,
          ...(snap.lockScopeId ? { lockScopeId: snap.lockScopeId } : {}),
        };
      }

      if (smallFilesToPack.length > 0) {
        await this.buildAndEncryptSmallFilePacks({
          items: smallFilesToPack,
          newBlobs,
          retainedObjectIds,
          manifestFiles,
          saveBaseSnapshots: true,
          onPackProgress: (bi, bt, count) => {
            const pct = 65 + Math.round((bi / Math.max(1, bt)) * 12);
            onProgress?.(pct, `Encrypting block ${bi}/${bt} (${count} files)`);
          },
        });
      }

      const blobCount = Object.keys(newBlobs).length;
      const currentKeyring = this.lockManager.getScopes();
      const basePaths = baseManifest ? Object.keys(baseManifest.files) : [];
      const nextPaths = Object.keys(manifestFiles);
      const hasDeletions = basePaths.some((p) => !(p in manifestFiles));
      const keyringChanged =
        Boolean(baseManifest) &&
        JSON.stringify(baseManifest?.keyring ?? {}) !== JSON.stringify(currentKeyring);

      if (
        baseManifest &&
        blobCount === 0 &&
        !hasDeletions &&
        !keyringChanged &&
        basePaths.length === nextPaths.length
      ) {
        let secondaryBackedUp = false;
        let secondaryError: string | undefined;
        if (
          !opts?.skipBackupToSecondary &&
          this.secondaryProvider &&
          this.secondaryProvider.isConfigured() &&
          !this.isSameRemoteProvider(provider, this.secondaryProvider)
        ) {
          onProgress?.(100, `Completed primary backup (up to date)`);
          await this.yieldUi();
          const secProgress = opts?.onSecondaryProgress ?? onProgress;
          try {
            secondaryBackedUp = await this.backupToSecondary(baseManifest, localFiles, {
              onlyIfOutOfSync: true,
              onProgress: secProgress,
            });
          } catch (secErr) {
            secondaryError = secErr instanceof Error ? secErr.message : String(secErr);
          }
        }
        pending.pendingLocalChanges = [];
        pending.skippedLargeFiles = skippedLargeFiles;
        pending.lastError = secondaryError ? `Secondary backup failed: ${secondaryError}` : null;
        pending.lastAttemptAt = new Date(this.nowFn()).toISOString();
        await this.persistState();
        if (!secondaryBackedUp && !secondaryError) {
          onProgress?.(100, "Already up to date (0 files changed)");
        } else if (secondaryBackedUp) {
          (opts?.onSecondaryProgress ?? onProgress)?.(100, "Secondary backup complete");
        }
        this.setStatus(
          pending.queuedConflicts.length > 0 ? "conflict" : "synced",
          secondaryError ? "Primary up to date (secondary failed)" : "Already up to date",
        );
        return {
          pushed: true,
          revisionId: baseManifest.revisionId,
          uploadedBlobCount: 0,
          secondaryBackedUp,
          ...(secondaryError ? { secondaryError } : {}),
          skippedLargeFiles,
          reason: secondaryBackedUp
            ? "Already up to date on primary; backed up to secondary."
            : "Already up to date (no changed files).",
        };
      }

      onProgress?.(78, "Encrypting file index...");
      const revisionId = await randomIdHex(16);
      const manifest: SyncManifest = {
        v: 1,
        revisionId,
        parentRevisionId: baseManifest?.revisionId ?? null,
        deviceId: settings.device.deviceId,
        deviceName: settings.device.deviceName,
        syncedAt: new Date(this.nowFn()).toISOString(),
        configDir: this.getConfigDir().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || undefined,
        files: manifestFiles,
        keyring: currentKeyring,
      };
      const manifestBytes = await this.encryptManifestBytes(manifest);

      onProgress?.(82, `Uploading ${blobCount} encrypted block(s)...`);
      if (opts?.shouldAbort?.()) {
        this.setStatus("local-only");
        return {
          pushed: false,
          revisionId: null,
          uploadedBlobCount: 0,
          secondaryBackedUp: false,
          skippedLargeFiles: [],
          reason: "Vault was locked; upload cancelled.",
        };
      }
      const commit = await provider.commitRevision({
        expectedHeadRefSha: head.headRefSha,
        revisionId,
        vaultHeader:
          this.isEncryptedSync() && !existingHeader && this.syncVaultHeader
            ? this.syncVaultHeader
            : undefined,
        manifestBytes,
        newBlobs,
        retainedObjectIds,
        onUploadProgress: (done, totalBlobs) => {
          const upPct = 82 + Math.round((done / Math.max(1, totalBlobs)) * 12);
          onProgress?.(upPct, `Uploading block ${done}/${totalBlobs}`);
        },
      });

      this.setBaseManifest(manifest);
      settings.lastSyncedRevisionId = revisionId;
      settings.lastPushedRevisionId = revisionId;
      settings.lastSyncedAt = manifest.syncedAt;
      settings.lastSyncedByDevice = settings.device.deviceName;
      settings.lastSyncedByDeviceId = settings.device.deviceId;
      settings.lastRemoteHeadRefSha = commit.newHeadRefSha;
      pending.pendingLocalChanges = [];
      pending.queuedConflicts = [];
      pending.skippedLargeFiles = skippedLargeFiles;
      pending.lastError = null;
      pending.lastAttemptAt = manifest.syncedAt;
      await this.persistState();

      if (
        provider.id === "github" &&
        provider.trimHistory &&
        settings.github.keepLastNCommits > 0
      ) {
        try {
          onProgress?.(96, `Keeping last ${settings.github.keepLastNCommits} commit(s)...`);
          const trimRes = await provider.trimHistory(settings.github.keepLastNCommits);
          if (trimRes.trimmed && trimRes.newHeadRefSha) {
            settings.lastRemoteHeadRefSha = trimRes.newHeadRefSha;
            await this.persistState();
          }
        } catch {
          // Non-fatal: the push commit itself succeeded safely.
        }
      }

      onProgress?.(100, `Completed primary backup (${provider.displayName})`);
      await this.yieldUi();

      let secondaryBackedUp = false;
      let secondaryError: string | undefined;
      if (
        !opts?.skipBackupToSecondary &&
        this.secondaryProvider &&
        this.secondaryProvider.isConfigured() &&
        !this.isSameRemoteProvider(provider, this.secondaryProvider)
      ) {
        const secProgress = opts?.onSecondaryProgress ?? onProgress;
        try {
          secondaryBackedUp = await this.backupToSecondary(manifest, localFiles, {
            primaryNewBlobs: newBlobs,
            primaryManifestBytes: manifestBytes,
            primaryRetainedObjectIds: retainedObjectIds,
            onProgress: secProgress,
          });
        } catch (secErr) {
          secondaryError = secErr instanceof Error ? secErr.message : String(secErr);
          pending.lastError = `Secondary backup failed: ${secondaryError}`;
          await this.persistState();
        }
      }

      if (secondaryBackedUp) {
        (opts?.onSecondaryProgress ?? onProgress)?.(100, "Secondary backup complete");
      } else if (!secondaryError) {
        onProgress?.(100, `Done (${Object.keys(newBlobs).length} uploaded)`);
      }
      this.setStatus(
        pending.queuedConflicts.length > 0 ? "conflict" : "synced",
        secondaryError
          ? `Synced ${revisionId.slice(0, 8)} (secondary failed)`
          : `Synced revision ${revisionId.slice(0, 8)}`,
      );
      return {
        pushed: true,
        revisionId,
        uploadedBlobCount: Object.keys(newBlobs).length,
        secondaryBackedUp,
        ...(secondaryError ? { secondaryError } : {}),
        skippedLargeFiles,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pending.lastError = msg;
      if (err instanceof RateLimitError) {
        pending.rateLimitedUntil = err.retryAtMs;
      }
      await this.persistState();
      this.setStatus("error", msg);
      throw err;
    }
  }

  /**
   * One-way backup to the secondary provider (encrypted or unencrypted, matching primary mode).
   * Never reads remote diffs to alter local files.
   */
  private isSameRemoteProvider(a: SyncProvider | null, b: SyncProvider | null): boolean {
    if (!a || !b) return false;
    if (a === b) return true;
    return a.id !== "memory" && a.id === b.id;
  }

  private collectEntryObjectIds(entry: SyncFileEntry): string[] {
    if (entry.segments && entry.segments.length > 0) {
      return entry.segments.map((s) => s.remoteObjectId);
    }
    return [entry.remoteObjectId];
  }

  /**
   * Mirrors the primary backup's already-encrypted blocks and manifest to the
   * secondary provider. Never re-reads or re-encrypts local files: unchanged
   * blocks already on secondary are skipped, newly pushed blocks are reused
   * directly from memory, and older blocks missing on secondary are copied
   * verbatim from the primary provider.
   */
  async backupToSecondary(
    manifest: SyncManifest,
    _localFiles?: Record<string, LocalFileSnapshot>,
    opts?: {
      onlyIfOutOfSync?: boolean;
      primaryNewBlobs?: Record<string, Uint8Array>;
      primaryManifestBytes?: Uint8Array;
      primaryRetainedObjectIds?: Set<string>;
      onProgress?: (pct: number, step: string) => void;
    },
  ): Promise<boolean> {
    const sec = this.secondaryProvider;
    if (!sec || !sec.isConfigured() || this.isSameRemoteProvider(this.primaryProvider, sec)) {
      return false;
    }
    const encryptedSync = this.isEncryptedSync();
    if (encryptedSync && (!this.syncVaultHeader || !this.syncDek)) {
      return false;
    }
    const onSecProgress = opts?.onProgress;
    onSecProgress?.(0, `Starting secondary backup (${sec.displayName})...`);
    await this.yieldUi();

    const head = await sec.getRemoteHead();
    const secObjectIds = new Set<string>();
    if (head.exists) {
      try {
        const secManifestBytes = await sec.readLatestManifest();
        if (secManifestBytes) {
          const secManifest = await this.decryptManifestBytes(secManifestBytes);
          if (opts?.onlyIfOutOfSync && secManifest.revisionId === manifest.revisionId) {
            return false;
          }
          for (const entry of Object.values(secManifest.files)) {
            for (const oid of this.collectEntryObjectIds(entry)) {
              secObjectIds.add(oid);
            }
          }
        }
      } catch {
        // Proceed to overwrite/repair secondary if its manifest cannot be read/decrypted.
      }
    }

    const existingHeader = encryptedSync && head.exists ? await sec.readVaultHeader() : null;
    const retainedObjectIds = opts?.primaryRetainedObjectIds
      ? new Set(opts.primaryRetainedObjectIds)
      : new Set<string>();
    if (!opts?.primaryRetainedObjectIds) {
      for (const entry of Object.values(manifest.files)) {
        for (const oid of this.collectEntryObjectIds(entry)) {
          retainedObjectIds.add(oid);
        }
      }
    }

    const missingObjectIds = Array.from(retainedObjectIds).filter((oid) => !secObjectIds.has(oid));
    const secNewBlobs: Record<string, Uint8Array> = {};
    const primary = this.primaryProvider;

    let copiedFromPrimary = 0;
    const toDownload = missingObjectIds.filter((oid) => !opts?.primaryNewBlobs?.[oid]);
    for (const oid of missingObjectIds) {
      const fromMem = opts?.primaryNewBlobs?.[oid];
      if (fromMem) {
        secNewBlobs[oid] = fromMem;
        continue;
      }
      if (!primary || !primary.isConfigured()) {
        throw new Error(`Secondary backup missing encrypted block ${oid} (primary unavailable).`);
      }
      copiedFromPrimary++;
      const dlPct = 5 + Math.round((copiedFromPrimary / Math.max(1, toDownload.length)) * 25);
      onSecProgress?.(
        dlPct,
        `Copying encrypted block ${copiedFromPrimary}/${toDownload.length} from primary...`,
      );
      secNewBlobs[oid] = await primary.downloadBlob(oid);
    }

    const manifestBytes =
      opts?.primaryManifestBytes ?? (await this.encryptManifestBytes(manifest));
    const uploadTotal = Object.keys(secNewBlobs).length;
    if (uploadTotal === 0) {
      onSecProgress?.(85, `Updating secondary index (${sec.displayName})...`);
    } else {
      onSecProgress?.(30, `Uploading ${uploadTotal} changed block(s) to ${sec.displayName}...`);
    }
    const headerChanged =
      encryptedSync &&
      this.syncVaultHeader &&
      JSON.stringify(existingHeader) !== JSON.stringify(this.syncVaultHeader);
    await sec.commitRevision({
      expectedHeadRefSha: head.headRefSha,
      revisionId: manifest.revisionId,
      vaultHeader: headerChanged ? this.syncVaultHeader! : undefined,
      manifestBytes,
      newBlobs: secNewBlobs,
      retainedObjectIds,
      onUploadProgress: (done, totalBlobs) => {
        const upPct = 30 + Math.round((done / Math.max(1, totalBlobs)) * 65);
        onSecProgress?.(upPct, `Uploading to secondary ${done}/${totalBlobs}...`);
      },
    });
    onSecProgress?.(100, "Secondary backup complete");
    return true;
  }

  /**
   * Restores an entire detected remote vault — or only themes, plugins, snippets,
   * and safe settings when `configOnly: true`. Uses an ephemeral pack cache so
   * each 7-8 MiB block is downloaded and decrypted once. Always excludes
   * AstralSync's own plugin directory, workspace files, vault-path registry, and
   * unsafe/absolute paths.
   */
  async restoreRemoteVault(
    onProgress?: (pct: number, step: string) => void,
    opts?: { configOnly?: boolean },
  ): Promise<{
    restoredCount: number;
    skippedLargeFiles: SkippedLargeFile[];
    configRestored: boolean;
    revisionId: string;
  }> {
    this.assertNetworkAllowed();
    const provider = this.primaryProvider;
    if (!provider || !provider.isConfigured()) {
      throw new Error("No primary sync provider configured.");
    }
    const settings = this.getSettings();
    const pending = this.getPending();
    const configDir = this.getConfigDir();
    onProgress?.(5, "Reading remote vault index...");
    const { headRefSha, manifest } = await this.readRemoteManifest(provider);
    if (!manifest) {
      throw new Error("No remote vault manifest found to restore.");
    }

    const sourceCfg = manifest.configDir || configDir;
    const configOnly = Boolean(opts?.configOnly);
    const entries = Object.values(manifest.files)
      .filter((e) => !shouldIgnoreVaultPath(e.logicalPath, sourceCfg, true))
      .filter((e) => (!configOnly ? true : isConfigPath(e.logicalPath, sourceCfg)))
      .sort((a, b) => a.logicalPath.localeCompare(b.logicalPath));
    const maxEncryptBytes = this.getMaxEncryptBytes();
    const skippedLargeFiles: SkippedLargeFile[] = [];
    const packCache = new Map<string, Uint8Array>();
    let restoredCount = 0;
    let configRestored = false;

    try {
      const total = Math.max(1, entries.length);
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const targetPath = remapRestoredPath(entry.logicalPath, manifest.configDir, configDir);
        if (shouldIgnoreVaultPath(targetPath, configDir, true)) {
          continue;
        }
        const pct = 15 + Math.round(((i + 1) / total) * 80);
        onProgress?.(pct, `Restoring ${i + 1}/${entries.length}...`);
        if (i === 0 || (i + 1) % 5 === 0 || i + 1 === entries.length) {
          await this.yieldUi();
        }
        if (this.isEncryptedSync() && entry.plainSize > maxEncryptBytes) {
          skippedLargeFiles.push({
            path: targetPath,
            sizeBytes: entry.plainSize,
            operation: "decrypt",
          });
          continue;
        }
        const { fileBytes, rawRemoteBlob } = await this.downloadAndDecryptEntry(
          entry,
          undefined,
          packCache,
        );
        try {
          await this.storage.writeBytes(targetPath, fileBytes);
          this.invalidateScanCache(targetPath);
          await this.saveEntryBaseSnapshot({ ...entry, logicalPath: targetPath }, fileBytes, rawRemoteBlob);
          restoredCount++;
          if (isConfigPath(targetPath, configDir)) {
            configRestored = true;
          }
        } finally {
          zeroBytes(fileBytes);
        }
      }
    } finally {
      for (const buf of packCache.values()) zeroBytes(buf);
      packCache.clear();
    }

    if (!configOnly) {
      this.setBaseManifest(manifest);
      settings.lastSyncedRevisionId = manifest.revisionId;
      settings.lastPushedRevisionId =
        manifest.deviceId === settings.device.deviceId ? manifest.revisionId : null;
      settings.lastSyncedAt = manifest.syncedAt;
      settings.lastSyncedByDevice = manifest.deviceName;
      settings.lastSyncedByDeviceId = manifest.deviceId;
      settings.lastRemoteHeadRefSha = headRefSha;
      pending.pendingLocalChanges = [];
      pending.queuedConflicts = [];
    }
    pending.skippedLargeFiles = skippedLargeFiles;
    pending.lastError = null;
    pending.lastAttemptAt = new Date(this.nowFn()).toISOString();
    await this.persistState();
    onProgress?.(100, `Restored ${restoredCount} file(s)`);
    this.setStatus(configOnly ? this.status : "synced", `Restored ${restoredCount} file(s)`);

    return {
      restoredCount,
      skippedLargeFiles,
      configRestored,
      revisionId: manifest.revisionId,
    };
  }

  async swapPrimaryAndSecondary(): Promise<void> {
    const s = this.getSettings();
    const oldPrimary = s.primaryProvider;
    s.primaryProvider = s.secondaryProvider;
    s.secondaryProvider = oldPrimary;
    const tmp = this.primaryProvider;
    this.primaryProvider = this.secondaryProvider;
    this.secondaryProvider = tmp;
    await this.persistState();
    this.refreshIdleStatus();
  }
}
