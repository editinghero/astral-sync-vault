import type {
  CommitResult,
  HistoryTrimResult,
  RemoteCommitSummary,
  RemoteHeadInfo,
  SyncVaultHeader,
} from "../../types";

export class RateLimitError extends Error {
  readonly retryAtMs: number;
  constructor(message: string, retryAtMs: number) {
    super(message);
    this.name = "RateLimitError";
    this.retryAtMs = retryAtMs;
  }
}

export class LeaseConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeaseConflictError";
  }
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

export class NetworkError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "NetworkError";
    this.status = status;
  }
}

export interface RemoteCommitPayload {
  expectedHeadRefSha: string | null;
  revisionId: string;
  vaultHeader?: SyncVaultHeader;
  manifestBytes: Uint8Array;
  newBlobs: Record<string, Uint8Array>; // key = opaque remoteObjectId e.g. "obj/<hex>.asb"
  retainedObjectIds: Set<string>;
  onUploadProgress?: (uploaded: number, total: number) => void;
}

export interface DriveChangesResult {
  newStartPageToken: string;
  changedFiles: Array<{ id: string; name: string; removed: boolean }>;
}

export interface SyncProvider {
  readonly id: "github" | "gdrive" | "memory";
  readonly displayName: string;
  isConfigured(): boolean;
  getRateLimitedUntil(): number;
  getRemoteHead(): Promise<RemoteHeadInfo>;
  readVaultHeader(): Promise<SyncVaultHeader | null>;
  readLatestManifest(): Promise<Uint8Array | null>;
  readManifestAtRef?(refSha: string): Promise<Uint8Array | null>;
  listCommits?(limit: number): Promise<RemoteCommitSummary[]>;
  downloadBlob(remoteObjectId: string, refSha?: string): Promise<Uint8Array>;
  commitRevision(payload: RemoteCommitPayload): Promise<CommitResult>;
  getChanges?(pageToken?: string): Promise<DriveChangesResult>;
  trimHistory?(keepLastN: number): Promise<HistoryTrimResult>;
}
