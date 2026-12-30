import type {
  CommitResult,
  GoogleDriveSettings,
  HttpClient,
  HttpRequest,
  HttpResponse,
  RemoteHeadInfo,
  SyncVaultHeader,
} from "../../types";
import { concatBytes, toBase64, utf8Decode, utf8Encode } from "../../crypto/encoding";
import { randomBytes } from "../../crypto/envelope";
import { computeBackoffMs, parseRateLimitHeaders } from "../http";
import {
  AuthError,
  LeaseConflictError,
  NetworkError,
  RateLimitError,
  type DriveChangesResult,
  type RemoteCommitPayload,
  type SyncProvider,
} from "./types";

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function generatePkcePair(): Promise<{
  codeVerifier: string;
  codeChallenge: string;
}> {
  const verifierBytes = await randomBytes(32);
  const codeVerifier = toBase64Url(verifierBytes);
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest(
      "SHA-256",
      utf8Encode(codeVerifier) as BufferSource,
    );
    return {
      codeVerifier,
      codeChallenge: toBase64Url(new Uint8Array(digest)),
    };
  }
  throw new Error("WebCrypto SHA-256 unavailable for PKCE generation.");
}

export function buildGoogleOAuthUrl(opts: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
}): string {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: "code",
    scope: GOOGLE_DRIVE_FILE_SCOPE,
    access_type: "offline",
    prompt: "consent",
    code_challenge: opts.codeChallenge,
    code_challenge_method: "S256",
    state: opts.state,
  });
  return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

export async function exchangeGoogleOAuthCode(
  http: HttpClient,
  opts: {
    clientId: string;
    clientSecret?: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
  },
): Promise<{ accessToken: string; refreshToken: string; expiresAt: number }> {
  const body = new URLSearchParams({
    client_id: opts.clientId,
    code: opts.code,
    redirect_uri: opts.redirectUri,
    grant_type: "authorization_code",
    code_verifier: opts.codeVerifier,
  });
  if (opts.clientSecret) body.set("client_secret", opts.clientSecret);
  const resp = await http({
    url: GOOGLE_TOKEN_URL,
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw new AuthError(`Google OAuth token exchange failed (HTTP ${resp.status}): ${resp.text}`);
  }
  const data = JSON.parse(resp.text) as {
    access_token: string;
    refresh_token?: string;
    expires_in: number;
  };
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? "",
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
  };
}

export class GoogleDriveSyncProvider implements SyncProvider {
  readonly id = "gdrive" as const;
  readonly displayName = "Google Drive (drive.file)";
  private rateLimitedUntil = 0;
  private failAttempts = 0;
  private fileIdCache = new Map<string, string>();
  private readonly getSettings: () => GoogleDriveSettings;
  private readonly saveSettings: () => Promise<void>;
  private readonly http: HttpClient;
  private readonly nowFn: () => number;

  constructor(
    getSettings: () => GoogleDriveSettings,
    saveSettings: () => Promise<void>,
    http: HttpClient,
    nowFn: () => number = () => Date.now(),
  ) {
    this.getSettings = getSettings;
    this.saveSettings = saveSettings;
    this.http = http;
    this.nowFn = nowFn;
  }

  isConfigured(): boolean {
    const s = this.getSettings();
    return Boolean(s.clientId.trim() && (s.accessToken.trim() || s.refreshToken.trim()));
  }

  getRateLimitedUntil(): number {
    return this.rateLimitedUntil;
  }

  private async ensureAccessToken(): Promise<string> {
    const s = this.getSettings();
    const now = this.nowFn();
    if (s.accessToken && s.tokenExpiresAt > now + 60_000) {
      return s.accessToken;
    }
    if (!s.refreshToken) {
      if (s.accessToken) return s.accessToken;
      throw new AuthError("Google Drive OAuth token missing. Authenticate in settings.");
    }
    const body = new URLSearchParams({
      client_id: s.clientId.trim(),
      refresh_token: s.refreshToken.trim(),
      grant_type: "refresh_token",
    });
    if (s.clientSecret.trim()) body.set("client_secret", s.clientSecret.trim());
    const resp = await this.http({
      url: GOOGLE_TOKEN_URL,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (resp.status < 200 || resp.status >= 300) {
      throw new AuthError(
        `Google Drive token refresh failed (HTTP ${resp.status}). Re-authenticate in settings.`,
      );
    }
    const data = JSON.parse(resp.text) as { access_token: string; expires_in: number };
    s.accessToken = data.access_token;
    s.tokenExpiresAt = now + (data.expires_in ?? 3600) * 1000;
    await this.saveSettings();
    return s.accessToken;
  }

  private async request(
    url: string,
    method: HttpRequest["method"],
    opts?: { headers?: Record<string, string>; body?: string | Uint8Array },
  ): Promise<HttpResponse> {
    const now = this.nowFn();
    if (this.rateLimitedUntil > now) {
      throw new RateLimitError(
        `Google Drive backoff active until ${new Date(this.rateLimitedUntil).toISOString()}`,
        this.rateLimitedUntil,
      );
    }
    const token = await this.ensureAccessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      ...(opts?.headers ?? {}),
    };
    let resp: HttpResponse;
    try {
      resp = await this.http({ url, method, headers, body: opts?.body });
    } catch (err) {
      this.failAttempts++;
      const waitMs = computeBackoffMs(this.failAttempts, null, 2000, 300_000);
      this.rateLimitedUntil = now + waitMs;
      throw new NetworkError(
        `Google Drive network failure: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (resp.status === 401) {
      throw new AuthError("Google Drive rejected access token (HTTP 401).");
    }

    const rl = parseRateLimitHeaders(resp.headers, now);
    if (resp.status === 429 || resp.status >= 500) {
      this.failAttempts++;
      const waitMs = computeBackoffMs(this.failAttempts, rl.retryAfterMs, 2000, 300_000);
      this.rateLimitedUntil = now + waitMs;
      throw new RateLimitError(
        `Google Drive throttled/unavailable (HTTP ${resp.status}). Backing off ${Math.ceil(waitMs / 1000)}s.`,
        this.rateLimitedUntil,
      );
    }

    if (resp.status >= 200 && resp.status < 300) {
      this.failAttempts = 0;
    }
    return resp;
  }

  private async ensureRootFolder(): Promise<string> {
    const s = this.getSettings();
    if (s.rootFolderId) return s.rootFolderId;

    const existing = await this.findByName("AstralSyncVault", "root", true);
    if (existing) {
      s.rootFolderId = existing.id;
      await this.saveSettings();
      return existing.id;
    }
    const createResp = await this.request(`${DRIVE_API}/files`, "POST", {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "AstralSyncVault",
        mimeType: "application/vnd.google-apps.folder",
      }),
    });
    if (createResp.status < 200 || createResp.status >= 300) {
      throw new NetworkError(`Failed to create Drive root folder (HTTP ${createResp.status})`);
    }
    const created = JSON.parse(createResp.text) as { id: string };
    s.rootFolderId = created.id;
    await this.saveSettings();
    return created.id;
  }

  private async findByName(
    name: string,
    parentId: string,
    isFolder = false,
  ): Promise<{ id: string; md5Checksum?: string; version?: string } | null> {
    const escaped = name.replace(/'/g, "\\'");
    const mimeClause = isFolder
      ? " and mimeType = 'application/vnd.google-apps.folder'"
      : " and mimeType != 'application/vnd.google-apps.folder'";
    const q = `name = '${escaped}' and '${parentId}' in parents and trashed = false${mimeClause}`;
    const url = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name,md5Checksum,version)&pageSize=5`;
    const resp = await this.request(url, "GET");
    if (resp.status < 200 || resp.status >= 300) {
      throw new NetworkError(`Drive search failed for ${name} (HTTP ${resp.status})`);
    }
    const data = JSON.parse(resp.text) as {
      files: Array<{ id: string; md5Checksum?: string; version?: string }>;
    };
    return data.files[0] ?? null;
  }

  private async downloadFileById(fileId: string): Promise<Uint8Array> {
    const resp = await this.request(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`, "GET");
    if (resp.status < 200 || resp.status >= 300) {
      throw new NetworkError(`Drive download failed (HTTP ${resp.status})`, resp.status);
    }
    return new Uint8Array(resp.arrayBuffer);
  }

  private async upsertMultipartFile(
    flatName: string,
    bytes: Uint8Array,
    mimeType: string,
    existingId?: string,
  ): Promise<{ id: string; version: string }> {
    const rootId = await this.ensureRootFolder();
    const boundary = `astralsync_${Math.random().toString(36).slice(2)}`;
    const metadata = existingId
      ? { name: flatName }
      : { name: flatName, parents: [rootId] };
    const preamble = utf8Encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    );
    const epilogue = utf8Encode(`\r\n--${boundary}--`);
    const body = concatBytes(preamble, bytes, epilogue);

    const url = existingId
      ? `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(existingId)}?uploadType=multipart&fields=id,version`
      : `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id,version`;
    const method = existingId ? "PATCH" : "POST";
    const resp = await this.request(url, method, {
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    });
    if (resp.status < 200 || resp.status >= 300) {
      throw new NetworkError(`Drive upload failed for ${flatName} (HTTP ${resp.status})`);
    }
    const parsed = JSON.parse(resp.text) as { id: string; version?: string };
    this.fileIdCache.set(flatName, parsed.id);
    return { id: parsed.id, version: parsed.version ?? parsed.id };
  }

  /**
   * Remote filenames stay opaque flat names inside AstralSyncVault folder
   * (e.g. `obj_3f8a...asb`, `meta_latest.asm`). Logical paths exist ONLY inside encrypted manifest.
   */
  private toDriveName(remotePath: string): string {
    return remotePath.replace(/\//g, "_");
  }

  async getChanges(pageToken?: string): Promise<DriveChangesResult> {
    const s = this.getSettings();
    let token = pageToken || s.startPageToken;
    if (!token) {
      const startResp = await this.request(`${DRIVE_API}/changes/startPageToken`, "GET");
      if (startResp.status < 200 || startResp.status >= 300) {
        throw new NetworkError(`Drive startPageToken failed (HTTP ${startResp.status})`);
      }
      const data = JSON.parse(startResp.text) as { startPageToken: string };
      s.startPageToken = data.startPageToken;
      await this.saveSettings();
      return { newStartPageToken: data.startPageToken, changedFiles: [] };
    }

    const changedFiles: Array<{ id: string; name: string; removed: boolean }> = [];
    let currentToken: string | undefined = token;
    let newStartPageToken = token;

    while (currentToken) {
      const url = `${DRIVE_API}/changes?pageToken=${encodeURIComponent(currentToken)}&includeRemoved=true&restrictToMyDrive=true&fields=nextPageToken,newStartPageToken,changes(removed,fileId,file(id,name,trashed))`;
      const resp = await this.request(url, "GET");
      if (resp.status < 200 || resp.status >= 300) {
        throw new NetworkError(`Drive changes.list failed (HTTP ${resp.status})`);
      }
      const page = JSON.parse(resp.text) as {
        nextPageToken?: string;
        newStartPageToken?: string;
        changes?: Array<{
          removed?: boolean;
          fileId: string;
          file?: { id: string; name: string; trashed?: boolean };
        }>;
      };
      for (const ch of page.changes ?? []) {
        changedFiles.push({
          id: ch.fileId,
          name: ch.file?.name ?? "",
          removed: Boolean(ch.removed || ch.file?.trashed),
        });
      }
      if (page.nextPageToken) {
        currentToken = page.nextPageToken;
      } else {
        newStartPageToken = page.newStartPageToken ?? currentToken;
        currentToken = undefined;
      }
    }

    s.startPageToken = newStartPageToken;
    await this.saveSettings();
    return { newStartPageToken, changedFiles };
  }

  async getRemoteHead(): Promise<RemoteHeadInfo> {
    const rootId = await this.ensureRootFolder();
    const manifest = await this.findByName("meta_latest.asm", rootId, false);
    if (!manifest) {
      return { exists: false, headRefSha: null, latestManifestObjectId: null };
    }
    this.fileIdCache.set("meta_latest.asm", manifest.id);
    const changes = await this.getChanges();
    return {
      exists: true,
      headRefSha: manifest.version ?? manifest.md5Checksum ?? manifest.id,
      latestManifestObjectId: "meta/latest.asm",
      changePageToken: changes.newStartPageToken,
    };
  }

  async readVaultHeader(): Promise<SyncVaultHeader | null> {
    const rootId = await this.ensureRootFolder();
    const file = await this.findByName("astralsync.vault.json", rootId, false);
    if (!file) return null;
    this.fileIdCache.set("astralsync.vault.json", file.id);
    const bytes = await this.downloadFileById(file.id);
    return JSON.parse(utf8Decode(bytes)) as SyncVaultHeader;
  }

  async readLatestManifest(): Promise<Uint8Array | null> {
    const rootId = await this.ensureRootFolder();
    const file = await this.findByName("meta_latest.asm", rootId, false);
    if (!file) return null;
    this.fileIdCache.set("meta_latest.asm", file.id);
    return this.downloadFileById(file.id);
  }

  async downloadBlob(remoteObjectId: string): Promise<Uint8Array> {
    const flat = this.toDriveName(remoteObjectId);
    let id = this.fileIdCache.get(flat);
    if (!id) {
      const rootId = await this.ensureRootFolder();
      const found = await this.findByName(flat, rootId, false);
      if (!found) {
        throw new NetworkError(`Drive encrypted blob not found: ${remoteObjectId}`, 404);
      }
      id = found.id;
      this.fileIdCache.set(flat, id);
    }
    return this.downloadFileById(id);
  }

  async commitRevision(payload: RemoteCommitPayload): Promise<CommitResult> {
    const currentHead = await this.getRemoteHead();
    if (currentHead.headRefSha !== payload.expectedHeadRefSha) {
      throw new LeaseConflictError(
        `Google Drive remote changed before upload (expected ${payload.expectedHeadRefSha ?? "empty"}, got ${currentHead.headRefSha ?? "empty"}).`,
      );
    }
    const rootId = await this.ensureRootFolder();

    if (payload.vaultHeader) {
      const existing = await this.findByName("astralsync.vault.json", rootId, false);
      await this.upsertMultipartFile(
        "astralsync.vault.json",
        utf8Encode(JSON.stringify(payload.vaultHeader, null, 2)),
        "application/json",
        existing?.id,
      );
    }

    for (const [remoteObjectId, bytes] of Object.entries(payload.newBlobs)) {
      const flat = this.toDriveName(remoteObjectId);
      const existing = await this.findByName(flat, rootId, false);
      await this.upsertMultipartFile(
        flat,
        bytes,
        "application/octet-stream",
        existing?.id,
      );
    }

    const existingManifest = await this.findByName("meta_latest.asm", rootId, false);
    const updated = await this.upsertMultipartFile(
      "meta_latest.asm",
      payload.manifestBytes,
      "application/octet-stream",
      existingManifest?.id,
    );

    return {
      newHeadRefSha: updated.version,
      revisionId: payload.revisionId,
    };
  }
}
