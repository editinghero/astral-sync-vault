import type {
  CommitResult,
  HistoryTrimResult,
  RemoteHeadInfo,
  SyncVaultHeader,
} from "../../types";
import { utf8Decode, utf8Encode } from "../../crypto/encoding";
import {
  LeaseConflictError,
  NetworkError,
  RateLimitError,
  type DriveChangesResult,
  type RemoteCommitPayload,
  type SyncProvider,
} from "./types";

interface MemoryCommit {
  sha: string;
  revisionId: string;
  tree: Map<string, Uint8Array>;
}

/**
 * In-memory SyncProvider implementing full remote semantics (atomic lease check,
 * opaque blob store, commit history trimming, simulated rate limits/outages).
 * Used for deterministic unit/integration tests and multi-device simulation.
 */
export class MemorySyncProvider implements SyncProvider {
  readonly id = "memory" as const;
  readonly displayName: string;
  commits: MemoryCommit[] = [];
  blobs = new Map<string, Uint8Array>();
  changeLog: Array<{ seq: number; id: string; name: string; removed: boolean }> = [];
  private seq = 0;
  private commitCounter = 0;
  private rateLimitedUntil = 0;
  failNextCommitWith: Error | null = null;
  failNextDownloadWith: Error | null = null;

  constructor(displayName = "Memory Remote") {
    this.displayName = displayName;
  }

  isConfigured(): boolean {
    return true;
  }

  getRateLimitedUntil(): number {
    return this.rateLimitedUntil;
  }

  triggerRateLimit(durationMs: number): void {
    this.rateLimitedUntil = Date.now() + durationMs;
  }

  private assertAvailable(): void {
    if (this.rateLimitedUntil > Date.now()) {
      throw new RateLimitError("Rate limited", this.rateLimitedUntil);
    }
  }

  async getRemoteHead(): Promise<RemoteHeadInfo> {
    this.assertAvailable();
    const head = this.commits[this.commits.length - 1];
    if (!head) {
      return {
        exists: false,
        headRefSha: null,
        latestManifestObjectId: null,
        changePageToken: String(this.seq),
      };
    }
    return {
      exists: true,
      headRefSha: head.sha,
      latestManifestObjectId: "meta/latest.asm",
      changePageToken: String(this.seq),
    };
  }

  async readVaultHeader(): Promise<SyncVaultHeader | null> {
    this.assertAvailable();
    const head = this.commits[this.commits.length - 1];
    if (!head) return null;
    const raw = head.tree.get("astralsync.vault.json");
    if (!raw) return null;
    return JSON.parse(utf8Decode(raw)) as SyncVaultHeader;
  }

  async readLatestManifest(): Promise<Uint8Array | null> {
    this.assertAvailable();
    const head = this.commits[this.commits.length - 1];
    if (!head) return null;
    const raw = head.tree.get("meta/latest.asm");
    return raw ? new Uint8Array(raw) : null;
  }

  async readManifestAtRef(refSha: string): Promise<Uint8Array | null> {
    this.assertAvailable();
    const target = this.commits.find((c) => c.sha === refSha);
    if (!target) return null;
    const raw = target.tree.get("meta/latest.asm");
    return raw ? new Uint8Array(raw) : null;
  }

  async listCommits(limit = 20): Promise<Array<{ sha: string; message: string; date: string }>> {
    this.assertAvailable();
    return this.commits
      .slice(-Math.max(1, limit))
      .reverse()
      .map((c) => ({
        sha: c.sha,
        message: `astralsync rev ${c.revisionId.slice(0, 12)}`,
        date: new Date().toISOString(),
      }));
  }

  async downloadBlob(remoteObjectId: string, refSha?: string): Promise<Uint8Array> {
    this.assertAvailable();
    if (this.failNextDownloadWith) {
      const err = this.failNextDownloadWith;
      this.failNextDownloadWith = null;
      throw err;
    }
    const commitTree = refSha
      ? this.commits.find((c) => c.sha === refSha)?.tree
      : undefined;
    const raw = commitTree?.get(remoteObjectId) ?? this.blobs.get(remoteObjectId);
    if (!raw) throw new NetworkError(`Missing remote object: ${remoteObjectId}`, 404);
    return new Uint8Array(raw);
  }

  async commitRevision(payload: RemoteCommitPayload): Promise<CommitResult> {
    this.assertAvailable();
    if (this.failNextCommitWith) {
      const err = this.failNextCommitWith;
      this.failNextCommitWith = null;
      throw err;
    }
    const currentHead = this.commits[this.commits.length - 1] ?? null;
    const currentSha = currentHead?.sha ?? null;
    if (currentSha !== payload.expectedHeadRefSha) {
      throw new LeaseConflictError(
        `Lease conflict: expected ${payload.expectedHeadRefSha ?? "null"}, actual ${currentSha ?? "null"}`,
      );
    }

    const nextTree = new Map<string, Uint8Array>(currentHead?.tree ?? []);
    if (payload.vaultHeader) {
      nextTree.set(
        "astralsync.vault.json",
        utf8Encode(JSON.stringify(payload.vaultHeader, null, 2)),
      );
    }
    for (const [objId, bytes] of Object.entries(payload.newBlobs)) {
      const copy = new Uint8Array(bytes);
      this.blobs.set(objId, copy);
      nextTree.set(objId, copy);
      this.changeLog.push({ seq: ++this.seq, id: objId, name: objId, removed: false });
    }
    const manifestCopy = new Uint8Array(payload.manifestBytes);
    nextTree.set("meta/latest.asm", manifestCopy);
    nextTree.set(`meta/revs/${payload.revisionId}.asm`, manifestCopy);
    this.changeLog.push({
      seq: ++this.seq,
      id: "meta/latest.asm",
      name: "meta/latest.asm",
      removed: false,
    });

    const sha = `mem-commit-${++this.commitCounter}-${payload.revisionId.slice(0, 6)}`;
    this.commits.push({ sha, revisionId: payload.revisionId, tree: nextTree });
    return { newHeadRefSha: sha, revisionId: payload.revisionId };
  }

  async getChanges(pageToken?: string): Promise<DriveChangesResult> {
    this.assertAvailable();
    const since = pageToken ? Number(pageToken) : 0;
    const entries = this.changeLog.filter((e) => e.seq > since);
    return {
      newStartPageToken: String(this.seq),
      changedFiles: entries.map((e) => ({ id: e.id, name: e.name, removed: e.removed })),
    };
  }

  async trimHistory(keepLastN: number): Promise<HistoryTrimResult> {
    const n = Math.floor(keepLastN);
    if (n <= 0) {
      return { trimmed: false, keptCommits: 0, newHeadRefSha: "" };
    }
    if (this.commits.length <= n) {
      return {
        trimmed: false,
        keptCommits: this.commits.length,
        newHeadRefSha: this.commits[this.commits.length - 1]?.sha ?? "",
      };
    }
    this.commits = this.commits.slice(-n);
    return {
      trimmed: true,
      keptCommits: n,
      newHeadRefSha: this.commits[this.commits.length - 1].sha,
      reason: "History trimmed (not secure erasure).",
    };
  }
}
