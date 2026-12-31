export type EnvelopePurpose =
  | "lock-payload"
  | "sync-blob"
  | "sync-manifest"
  | "export-archive";

export type ScopeType = "vault" | "folder" | "note" | "sync" | "export";

export type StartupMode = "pull" | "read-only" | "edit";

export type SyncStatus =
  | "local-only"
  | "read-only"
  | "pending"
  | "syncing"
  | "synced"
  | "conflict"
  | "error";

export type ProviderId = "github" | "gdrive" | "memory" | "none";

export type LockState = "unlocked" | "locked";

export type ChangeType =
  | "added"
  | "edited"
  | "renamed"
  | "moved"
  | "deleted"
  | "lock-status-changed"
  | "conflict";

export type DiffSide = "local" | "remote" | "both" | "none";

export type DiffAction =
  | "view-diff"
  | "keep-local"
  | "use-remote"
  | "merge"
  | "keep-both";

export interface KdfParams {
  alg: "argon2id13";
  opsLimit: number;
  memLimit: number;
  saltB64: string;
}

export interface KeySlot {
  slotId: string;
  type: "password";
  kdf: KdfParams;
  wrapNonceB64: string;
  wrappedDekB64: string;
}

export interface EnvelopeHeader {
  v: 1;
  purpose: EnvelopePurpose;
  alg: "xchacha20poly1305-ietf";
  scopeId: string;
  scopeType: ScopeType;
  chunkSize: number;
  chunkCount: number;
  keySlots?: KeySlot[];
}

export interface ParsedEnvelope {
  header: EnvelopeHeader;
  headerBytes: Uint8Array;
  prefixBytes: Uint8Array;
  chunksOffset: number;
  rawBytes: Uint8Array;
}

export interface LockScopeRecord {
  scopeId: string;
  scopeType: "vault" | "folder" | "note";
  targetPath: string; // "" for vault, folder path without trailing slash, or file path
  keySlots: KeySlot[];
}

export interface DeviceInfo {
  deviceId: string;
  deviceName: string;
}

export interface SyncFileSegment {
  remoteObjectId: string; // opaque obj/<32-hex>.asb (<= 8 MiB encrypted block)
  offset: number; // byte offset inside decrypted block payload
  length: number; // byte length of this segment
}

export interface SyncFileEntry {
  logicalPath: string;
  remoteObjectId: string; // opaque obj/<32-hex>.asb (single-file blob, pack block, or first segment)
  contentHash: string; // BLAKE2b-256 hex of raw local disk bytes
  plainSize: number; // byte length of local disk bytes
  lockState: LockState;
  lockScopeId?: string;
  packOffset?: number; // byte offset inside decrypted ASPK pack block
  packLength?: number; // raw payload length inside pack block
  segments?: SyncFileSegment[]; // populated when a larger file (> 7 MiB) is split across encrypted blocks
}

export interface SyncManifest {
  v: 1;
  revisionId: string;
  parentRevisionId: string | null;
  deviceId: string;
  deviceName: string;
  syncedAt: string; // display-only ISO-8601 UTC timestamp
  configDir?: string; // vault config folder name (e.g. ".obsidian") so restores remap safely without OS paths
  files: Record<string, SyncFileEntry>;
  keyring: Record<string, LockScopeRecord>;
}

export interface SyncVaultHeader {
  v: 1;
  purpose: "sync-vault-header";
  scopeId: string;
  scopeType: "sync";
  keySlots: KeySlot[];
}

export interface BootGateHeader {
  v: 1;
  purpose: "boot-gate";
  scopeId: string;
  keySlots: KeySlot[];
}

export interface LocalFileSnapshot {
  logicalPath: string;
  contentHash: string;
  plainSize: number;
  lockState: LockState;
  lockScopeId?: string;
}

export interface DiffRow {
  id: string;
  logicalPath: string;
  previousPath?: string; // populated for renamed/moved
  itemName: string;
  folder: string;
  changeType: ChangeType;
  localStatus: string;
  remoteStatus: string;
  syncedBy: string;
  syncedAt: string;
  isLocked: boolean;
  lockScopeId?: string;
  requiresConfirmation: boolean;
  confirmationReason?: "deletion" | "large-replacement";
  baseEntry?: SyncFileEntry;
  localEntry?: LocalFileSnapshot;
  remoteEntry?: SyncFileEntry;
  availableActions: DiffAction[];
}

export interface RemoteHeadInfo {
  exists: boolean;
  headRefSha: string | null; // Git commit SHA or Drive revision token
  latestManifestObjectId: string | null;
  changePageToken?: string | null;
}

export interface CommitResult {
  newHeadRefSha: string;
  revisionId: string;
}

export interface HistoryTrimResult {
  trimmed: boolean;
  keptCommits: number;
  newHeadRefSha: string;
  reason?: string;
}

export interface RemoteCommitSummary {
  sha: string;
  message: string;
  date: string;
}

export interface HttpRequest {
  url: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: string | ArrayBuffer | Uint8Array;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  arrayBuffer: ArrayBuffer;
}

export type HttpClient = (req: HttpRequest) => Promise<HttpResponse>;

export interface GitHubSettings {
  authMethod: "pat" | "device-flow";
  clientId: string;
  owner: string;
  repo: string;
  branch: string;
  token: string;
  refreshToken: string;
  tokenExpiresAt: number;
  connectedUser: string;
  keepLastNCommits: number;
  cooldownSeconds: number;
}

export interface GoogleDriveSettings {
  clientId: string;
  clientSecret: string; // optional for PKCE public client
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: number;
  rootFolderId: string;
  /** Drive folder for this vault. Empty/absent means the default folder. */
  folderName?: string;
  startPageToken: string;
  pollIntervalSeconds: number;
}

export interface KdfSettings {
  opsLimit: number;
  memLimit: number;
}

export interface AstralSyncSettings {
  device: DeviceInfo;
  kdf: KdfSettings;
  setupCompleted: boolean;
  encryptedBackup?: boolean;
  useSamePasswordForLocks: boolean;
  bootGateHeader: BootGateHeader | null;
  bootFailedAttempts: number;
  bootLockoutUntil: number;
  promptStartupMode: boolean;
  openHomeOnStartup?: boolean; // default false: do not open AstralSync Home automatically on launch
  idleLockMinutes: number;
  maxEncryptFileMiB?: number; // default 15 MiB for mobile (Android/iOS) & low-RAM safety
  syncVaultConfig?: boolean; // default true: include Obsidian settings, themes, snippets, and other plugins in sync
  requireMasterPasswordOnOpen?: boolean; // default false: optional screen lock even when files are unlocked on disk
  vaultLocked?: boolean;
  primaryProvider: "github" | "gdrive" | "none";
  secondaryProvider: "github" | "gdrive" | "none";
  github: GitHubSettings;
  gdrive: GoogleDriveSettings;
  lastSyncedRevisionId: string | null;
  lastPushedRevisionId: string | null;
  lastSyncedAt: string | null;
  lastSyncedByDevice: string | null;
  lastSyncedByDeviceId: string | null;
  lastRemoteHeadRefSha: string | null;
  paused: boolean;
}

export interface SkippedLargeFile {
  path: string;
  sizeBytes: number;
  operation: "encrypt" | "decrypt" | "push";
}

export interface PendingSyncState {
  queuedConflicts: DiffRow[];
  pendingLocalChanges: DiffRow[];
  lastAutoApplied: Array<{
    logicalPath: string;
    changeType: ChangeType;
    appliedAt: string;
    backupPath: string;
  }>;
  skippedLargeFiles?: SkippedLargeFile[];
  lastError: string | null;
  lastAttemptAt: string | null;
  rateLimitedUntil: number;
}

export interface PersistedPluginState {
  settings: AstralSyncSettings;
  locks: Record<string, LockScopeRecord>;
  baseManifest: SyncManifest | null;
  pending: PendingSyncState;
  sessionActiveUnlocked: boolean; // cleared on lockAll/close
  sessionUnlockedAt: string | null;
  sessionDirtyWriteInProgress?: boolean; // true only during active encrypted write
  deletedScopeIds?: string[]; // prevents removed lock scopes from resurrecting on Pull
}

export const DEFAULT_KDF_OPS_LIMIT = 3;
export const DEFAULT_KDF_MEM_LIMIT = 64 * 1024 * 1024; // 64 MiB
export const DEFAULT_CHUNK_SIZE = 1024 * 1024; // 1 MiB
export const DEFAULT_GITHUB_COOLDOWN_SECONDS = 30;
export const DEFAULT_GDRIVE_POLL_SECONDS = 30;
export const DEFAULT_KEEP_LAST_COMMITS = 7;
export const LARGE_REPLACEMENT_DROP_RATIO = 0.4; // >40% shrink or >50% lines changed
export const MAX_SAFE_ENCRYPT_BYTES = 15 * 1024 * 1024; // 15 MiB safe mobile (Android/iOS) ceiling
export const DEFAULT_MAX_ENCRYPT_MIB = 15;
export const SMALL_FILE_PACK_THRESHOLD_BYTES = 7 * 1024 * 1024; // pack all files <= 7 MiB into 7-8 MiB blocks
export const PACK_TARGET_BYTES = 7 * 1024 * 1024; // 7 MiB target block size (6-8 MiB range)
export const PACK_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB hard cap per encrypted block

export function resolveMaxEncryptBytes(maxEncryptFileMiB?: number): number {
  if (typeof maxEncryptFileMiB !== "number" || !Number.isFinite(maxEncryptFileMiB) || maxEncryptFileMiB <= 0) {
    return MAX_SAFE_ENCRYPT_BYTES;
  }
  return Math.max(1, Math.min(200, Math.floor(maxEncryptFileMiB))) * 1024 * 1024;
}
