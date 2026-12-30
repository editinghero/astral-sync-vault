import type {
  CommitResult,
  GitHubSettings,
  HistoryTrimResult,
  HttpClient,
  HttpRequest,
  HttpResponse,
  RemoteCommitSummary,
  RemoteHeadInfo,
  SyncVaultHeader,
} from "../../types";
import { fromBase64, toBase64, utf8Decode, utf8Encode } from "../../crypto/encoding";
import { computeBackoffMs, parseRateLimitHeaders } from "../http";
import {
  AuthError,
  LeaseConflictError,
  NetworkError,
  RateLimitError,
  type RemoteCommitPayload,
  type SyncProvider,
} from "./types";

const GITHUB_API = "https://api.github.com";
const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
const GITHUB_OAUTH_TOKEN_URL = "https://github.com/login/oauth/access_token";

export interface GitHubDeviceCodeResponse {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export type GitHubDevicePollResult =
  | { status: "pending" }
  | { status: "slow_down"; interval: number }
  | {
      status: "complete";
      accessToken: string;
      refreshToken: string;
      expiresAt: number;
    };

/**
 * Initiates GitHub App OAuth 2.0 Device Flow (public client, NO client_secret).
 * Do NOT pass a classic `repo` scope - GitHub App permissions are fine-grained
 * and restricted to only the repositories chosen by the user on install.
 */
export async function startGitHubDeviceFlow(
  http: HttpClient,
  clientId: string,
): Promise<GitHubDeviceCodeResponse> {
  const cid = clientId.trim();
  if (!cid) throw new Error("GitHub App Client ID is required.");
  const resp = await http({
    url: GITHUB_DEVICE_CODE_URL,
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ client_id: cid }).toString(),
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw new AuthError(
      `GitHub Device Flow start failed (HTTP ${resp.status}): ${resp.text.slice(0, 200)}`,
    );
  }
  const data = JSON.parse(resp.text) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    expires_in?: number;
    interval?: number;
    error_description?: string;
    error?: string;
  };
  if (data.error || !data.device_code || !data.user_code || !data.verification_uri) {
    throw new AuthError(
      `GitHub Device Flow error: ${data.error_description ?? data.error ?? "missing fields"}`,
    );
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    expiresIn: data.expires_in ?? 900,
    interval: Math.max(5, data.interval ?? 5),
  };
}

export async function pollGitHubDeviceToken(
  http: HttpClient,
  clientId: string,
  deviceCode: string,
  nowMs: number = Date.now(),
): Promise<GitHubDevicePollResult> {
  const body = new URLSearchParams({
    client_id: clientId.trim(),
    device_code: deviceCode,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  const resp = await http({
    url: GITHUB_OAUTH_TOKEN_URL,
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw new NetworkError(
      `GitHub token poll failed (HTTP ${resp.status}): ${resp.text.slice(0, 200)}`,
      resp.status,
    );
  }
  const data = JSON.parse(resp.text) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    interval?: number;
    error?: string;
    error_description?: string;
  };
  if (data.access_token) {
    return {
      status: "complete",
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? "",
      expiresAt: data.expires_in ? nowMs + data.expires_in * 1000 : 0,
    };
  }
  if (data.error === "authorization_pending") {
    return { status: "pending" };
  }
  if (data.error === "slow_down") {
    return { status: "slow_down", interval: Math.max(10, data.interval ?? 10) };
  }
  throw new AuthError(
    `GitHub login failed: ${data.error_description ?? data.error ?? "unknown error"}`,
  );
}

export async function refreshGitHubUserToken(
  http: HttpClient,
  clientId: string,
  refreshToken: string,
  nowMs: number = Date.now(),
): Promise<{ accessToken: string; refreshToken: string; expiresAt: number }> {
  const body = new URLSearchParams({
    client_id: clientId.trim(),
    grant_type: "refresh_token",
    refresh_token: refreshToken.trim(),
  });
  const resp = await http({
    url: GITHUB_OAUTH_TOKEN_URL,
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw new AuthError(
      `GitHub token refresh failed (HTTP ${resp.status}). Sign in again in Settings.`,
    );
  }
  const data = JSON.parse(resp.text) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!data.access_token) {
    throw new AuthError(
      `GitHub token refresh rejected: ${data.error_description ?? data.error ?? "unknown error"}`,
    );
  }
  return {
    accessToken: data.access_token,
    // GitHub refresh tokens rotate on use; always store the newest value.
    refreshToken: data.refresh_token ?? refreshToken,
    expiresAt: data.expires_in ? nowMs + data.expires_in * 1000 : 0,
  };
}

export class GitHubSyncProvider implements SyncProvider {
  readonly id = "github" as const;
  readonly displayName = "GitHub (Private Repo)";
  private rateLimitedUntil = 0;
  private failAttempts = 0;
  private readonly settings: () => GitHubSettings;
  private readonly http: HttpClient;
  private readonly nowFn: () => number;
  private readonly saveSettings?: () => Promise<void>;

  constructor(
    getSettings: () => GitHubSettings,
    http: HttpClient,
    nowFn: () => number = () => Date.now(),
    saveSettings?: () => Promise<void>,
  ) {
    this.settings = getSettings;
    this.http = http;
    this.nowFn = nowFn;
    this.saveSettings = saveSettings;
  }

  isConfigured(): boolean {
    const s = this.settings();
    const hasCred = Boolean(
      s.token.trim() || (s.authMethod === "device-flow" && s.clientId.trim() && s.refreshToken.trim()),
    );
    return Boolean(s.owner.trim() && s.repo.trim() && (s.branch.trim() || "main") && hasCred);
  }

  async fetchUserAndRepos(): Promise<{
    login: string;
    repos: Array<{ name: string; owner: string; fullName: string; isPrivate: boolean; defaultBranch: string }>;
  }> {
    const userResp = await this.request(`${GITHUB_API}/user`, "GET");
    const user = this.parseJson<{ login: string }>(userResp, "getCurrentUser");
    const s = this.settings();
    s.connectedUser = user.login;
    if (!s.owner.trim()) s.owner = user.login;
    if (this.saveSettings) await this.saveSettings();

    const reposResp = await this.request(
      `${GITHUB_API}/user/repos?affiliation=owner,collaborator&sort=updated&per_page=100`,
      "GET",
    );
    const rawRepos = this.parseJson<
      Array<{
        name: string;
        full_name: string;
        private: boolean;
        default_branch?: string;
        owner: { login: string };
      }>
    >(reposResp, "listRepos");

    return {
      login: user.login,
      repos: rawRepos
        .filter((r) => r.private)
        .map((r) => ({
          name: r.name,
          owner: r.owner.login,
          fullName: r.full_name,
          isPrivate: r.private,
          defaultBranch: r.default_branch || "main",
        })),
    };
  }

  async createPrivateRepo(repoName: string): Promise<{ owner: string; repo: string; branch: string }> {
    const clean = repoName.trim().replace(/[^A-Za-z0-9_.-]/g, "-");
    if (!clean) throw new Error("Repository name cannot be empty.");
    const resp = await this.request(`${GITHUB_API}/user/repos`, "POST", {
      name: clean,
      private: true,
      auto_init: true,
      description: "Encrypted AstralSync vault storage",
    });
    const created = this.parseJson<{
      name: string;
      default_branch?: string;
      owner: { login: string };
    }>(resp, "createPrivateRepo");
    return {
      owner: created.owner.login,
      repo: created.name,
      branch: created.default_branch || "main",
    };
  }

  private async ensureAccessToken(): Promise<string> {
    const s = this.settings();
    const now = this.nowFn();
    const expiring = s.tokenExpiresAt > 0 && s.tokenExpiresAt <= now + 60_000;
    if (
      s.authMethod === "device-flow" &&
      s.clientId.trim() &&
      s.refreshToken.trim() &&
      (!s.token.trim() || expiring)
    ) {
      const refreshed = await refreshGitHubUserToken(
        this.http,
        s.clientId,
        s.refreshToken,
        now,
      );
      s.token = refreshed.accessToken;
      s.refreshToken = refreshed.refreshToken;
      s.tokenExpiresAt = refreshed.expiresAt;
      if (this.saveSettings) await this.saveSettings();
    }
    if (!s.token.trim()) {
      throw new AuthError("GitHub token missing. Sign in or paste a fine-grained PAT in Settings.");
    }
    return s.token.trim();
  }

  async testConnection(): Promise<{
    login: string;
    repoFullName?: string;
    isPrivate?: boolean;
    canPush?: boolean;
    defaultBranch?: string;
  }> {
    const userResp = await this.request(`${GITHUB_API}/user`, "GET");
    const user = this.parseJson<{ login: string }>(userResp, "getCurrentUser");
    const s = this.settings();
    s.connectedUser = user.login;
    if (this.saveSettings) await this.saveSettings();
    if (!s.owner.trim() || !s.repo.trim()) {
      return { login: user.login };
    }
    const repoResp = await this.request(this.repoBase, "GET");
    const repo = this.parseJson<{
      full_name: string;
      private: boolean;
      default_branch?: string;
      permissions?: { push?: boolean };
    }>(repoResp, "checkRepo");
    if (repo.default_branch) {
      s.branch = repo.default_branch;
      if (this.saveSettings) await this.saveSettings();
    }
    return {
      login: user.login,
      repoFullName: repo.full_name,
      isPrivate: repo.private,
      canPush: repo.permissions?.push,
      defaultBranch: repo.default_branch || s.branch || "main",
    };
  }

  getRateLimitedUntil(): number {
    return this.rateLimitedUntil;
  }

  private get repoBase(): string {
    const s = this.settings();
    return `${GITHUB_API}/repos/${encodeURIComponent(s.owner.trim())}/${encodeURIComponent(s.repo.trim())}`;
  }

  private async request(
    url: string,
    method: HttpRequest["method"],
    bodyObj?: unknown,
  ): Promise<HttpResponse> {
    const now = this.nowFn();
    if (this.rateLimitedUntil > now) {
      throw new RateLimitError(
        `GitHub rate limit active until ${new Date(this.rateLimitedUntil).toISOString()}`,
        this.rateLimitedUntil,
      );
    }
    const token = await this.ensureAccessToken();
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "AstralSync-Obsidian/0.1.12",
    };
    let body: string | undefined;
    if (bodyObj !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(bodyObj);
    }

    let resp: HttpResponse;
    try {
      resp = await this.http({ url, method, headers, body });
    } catch (err) {
      this.failAttempts++;
      throw new NetworkError(
        `GitHub network failure: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const rl = parseRateLimitHeaders(resp.headers, now);
    if (resp.status === 429 || (resp.status === 403 && rl.remaining === 0) || rl.retryAfterMs !== null) {
      this.failAttempts++;
      const waitMs =
        rl.resetAtMs && rl.resetAtMs > now
          ? rl.resetAtMs - now
          : computeBackoffMs(this.failAttempts, rl.retryAfterMs, 5000, 3_600_000);
      this.rateLimitedUntil = now + waitMs;
      throw new RateLimitError(
        `GitHub rate limit hit (HTTP ${resp.status}). Backing off for ${Math.ceil(waitMs / 1000)}s.`,
        this.rateLimitedUntil,
      );
    }

    if (resp.status === 401) {
      throw new AuthError("GitHub authentication failed (HTTP 401). Check your fine-grained PAT.");
    }

    if (resp.status >= 200 && resp.status < 300) {
      this.failAttempts = 0;
      if (rl.remaining === 0 && rl.resetAtMs && rl.resetAtMs > now) {
        this.rateLimitedUntil = rl.resetAtMs;
      }
    }

    return resp;
  }

  private parseJson<T>(resp: HttpResponse, context: string): T {
    if (resp.status < 200 || resp.status >= 300) {
      throw new NetworkError(
        `GitHub ${context} failed (HTTP ${resp.status}): ${resp.text.slice(0, 200)}`,
        resp.status,
      );
    }
    return JSON.parse(resp.text) as T;
  }

  async getRemoteHead(): Promise<RemoteHeadInfo> {
    const s = this.settings();
    const resp = await this.request(
      `${this.repoBase}/git/ref/heads/${encodeURIComponent(s.branch.trim())}`,
      "GET",
    );
    if (resp.status === 404 || resp.status === 409) {
      return { exists: false, headRefSha: null, latestManifestObjectId: null };
    }
    const data = this.parseJson<{ object: { sha: string } }>(resp, "getRemoteHead");
    return {
      exists: true,
      headRefSha: data.object.sha,
      latestManifestObjectId: "meta/latest.asm",
    };
  }

  private async getContentBytes(repoPath: string, refSha?: string): Promise<Uint8Array | null> {
    const s = this.settings();
    const ref = refSha || s.branch.trim() || "main";
    const encodedPath = repoPath.split("/").map(encodeURIComponent).join("/");
    const resp = await this.request(
      `${this.repoBase}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
      "GET",
    );
    if (resp.status === 404 || resp.status === 409) return null;
    const data = this.parseJson<{
      content?: string;
      sha?: string;
      encoding?: string;
    }>(resp, `getContent(${repoPath})`);

    if (data.content && data.encoding === "base64") {
      return fromBase64(data.content);
    }
    if (data.sha) {
      // Files > 1 MiB omit inline content on /contents; fetch via Git Blobs API
      const blobResp = await this.request(
        `${this.repoBase}/git/blobs/${encodeURIComponent(data.sha)}`,
        "GET",
      );
      const blob = this.parseJson<{ content: string; encoding: string }>(
        blobResp,
        `getBlob(${repoPath})`,
      );
      return fromBase64(blob.content);
    }
    throw new NetworkError(`GitHub returned empty content for ${repoPath}`);
  }

  async readVaultHeader(): Promise<SyncVaultHeader | null> {
    const bytes = await this.getContentBytes("astralsync.vault.json");
    if (!bytes) return null;
    return JSON.parse(utf8Decode(bytes)) as SyncVaultHeader;
  }

  async readLatestManifest(): Promise<Uint8Array | null> {
    return this.getContentBytes("meta/latest.asm");
  }

  async readManifestAtRef(refSha: string): Promise<Uint8Array | null> {
    return this.getContentBytes("meta/latest.asm", refSha);
  }

  async listCommits(limit = 20): Promise<RemoteCommitSummary[]> {
    const head = await this.getRemoteHead();
    if (!head.exists || !head.headRefSha) return [];
    const perPage = Math.max(1, Math.min(100, Math.floor(limit)));
    const resp = await this.request(
      `${this.repoBase}/commits?sha=${encodeURIComponent(head.headRefSha)}&per_page=${perPage}`,
      "GET",
    );
    if (resp.status === 404 || resp.status === 409) return [];
    const data = this.parseJson<
      Array<{
        sha: string;
        commit: { message: string; author?: { date?: string }; committer?: { date?: string } };
      }>
    >(resp, "listCommits");
    return data.map((c) => ({
      sha: c.sha,
      message: c.commit.message || "(no message)",
      date: c.commit.committer?.date || c.commit.author?.date || "",
    }));
  }

  async downloadBlob(remoteObjectId: string, refSha?: string): Promise<Uint8Array> {
    const bytes = await this.getContentBytes(remoteObjectId, refSha);
    if (!bytes) {
      throw new NetworkError(`Remote encrypted object not found: ${remoteObjectId}`, 404);
    }
    return bytes;
  }

  /**
   * Initializes an empty GitHub repository because GitHub returns HTTP 409 on
   * POST /git/blobs for a repo with 0 commits.
   *
   * 1) Try Contents API WITHOUT `branch` (passing a non-existent branch triggers HTTP 404).
   * 2) If Contents API still returns 404/409, fall back to creating an initial commit on the
   *    standard empty Git tree and pointing refs/heads/<branch> at it.
   */
  private async bootstrapEmptyRepo(
    branch: string,
    vaultHeader?: SyncVaultHeader,
  ): Promise<{ commitSha: string; wroteVaultHeader: boolean }> {
    const initialPath = vaultHeader ? "astralsync.vault.json" : ".astralsync-init";
    const initialBytes = vaultHeader
      ? utf8Encode(JSON.stringify(vaultHeader, null, 2))
      : utf8Encode("astralsync\n");
    const putResp = await this.request(
      `${this.repoBase}/contents/${encodeURIComponent(initialPath)}`,
      "PUT",
      {
        message: "astralsync init",
        content: toBase64(initialBytes),
      },
    );
    if (putResp.status >= 200 && putResp.status < 300) {
      const putData = JSON.parse(putResp.text) as { commit: { sha: string } };
      return {
        commitSha: putData.commit.sha,
        wroteVaultHeader: Boolean(vaultHeader),
      };
    }

    if (putResp.status === 404 || putResp.status === 409) {
      const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
      const emptyCommitResp = await this.request(
        `${this.repoBase}/git/commits`,
        "POST",
        {
          message: "astralsync init",
          tree: EMPTY_TREE_SHA,
          parents: [],
        },
      );
      if (emptyCommitResp.status >= 200 && emptyCommitResp.status < 300) {
        const emptyCommit = JSON.parse(emptyCommitResp.text) as { sha: string };
        const refResp = await this.request(
          `${this.repoBase}/git/refs`,
          "POST",
          {
            ref: `refs/heads/${branch}`,
            sha: emptyCommit.sha,
          },
        );
        if (refResp.status >= 200 && refResp.status < 300) {
          return {
            commitSha: emptyCommit.sha,
            wroteVaultHeader: false,
          };
        }
      }
      throw new NetworkError(
        `GitHub could not initialize this repository (HTTP ${putResp.status}). Verify your token has "Contents: Read and write" access to this repository (fine-grained tokens must select the repo under "Only select repositories"), or initialize it on GitHub by enabling "Add a README file" and try again.`,
        putResp.status,
      );
    }

    throw new NetworkError(
      `GitHub bootstrapEmptyRepo failed (HTTP ${putResp.status}): ${putResp.text.slice(0, 200)}`,
      putResp.status,
    );
  }

  private async createBlob(bytes: Uint8Array): Promise<string> {
    const resp = await this.request(`${this.repoBase}/git/blobs`, "POST", {
      content: toBase64(bytes),
      encoding: "base64",
    });
    const data = this.parseJson<{ sha: string }>(resp, "createBlob");
    return data.sha;
  }

  async commitRevision(payload: RemoteCommitPayload): Promise<CommitResult> {
    // Always re-check remote ref SHA before pushing (never blind push).
    const currentHead = await this.getRemoteHead();
    if (currentHead.headRefSha !== payload.expectedHeadRefSha) {
      throw new LeaseConflictError(
        `Remote branch moved before push (expected ${payload.expectedHeadRefSha ?? "empty"}, got ${currentHead.headRefSha ?? "empty"}). Pull and review differences first.`,
      );
    }

    const s = this.settings();
    const branch = s.branch.trim() || "main";
    let parentCommitSha = currentHead.headRefSha;
    let bootstrappedVaultHeader = false;

    // Empty GitHub repositories reject POST /git/blobs with HTTP 409; initialize first.
    if (!currentHead.exists) {
      const boot = await this.bootstrapEmptyRepo(branch, payload.vaultHeader);
      parentCommitSha = boot.commitSha;
      bootstrappedVaultHeader = boot.wroteVaultHeader;
    }

    const treeEntries: Array<{
      path: string;
      mode: "100644";
      type: "blob";
      sha: string;
    }> = [];

    if (payload.vaultHeader && !bootstrappedVaultHeader) {
      const headerSha = await this.createBlob(
        utf8Encode(JSON.stringify(payload.vaultHeader, null, 2)),
      );
      treeEntries.push({
        path: "astralsync.vault.json",
        mode: "100644",
        type: "blob",
        sha: headerSha,
      });
    }

    const blobEntries = Object.entries(payload.newBlobs);
    for (let bi = 0; bi < blobEntries.length; bi++) {
      const [remoteObjId, bytes] = blobEntries[bi];
      const blobSha = await this.createBlob(bytes);
      treeEntries.push({
        path: remoteObjId,
        mode: "100644",
        type: "blob",
        sha: blobSha,
      });
      payload.onUploadProgress?.(bi + 1, blobEntries.length);
    }

    const manifestSha = await this.createBlob(payload.manifestBytes);
    treeEntries.push({
      path: "meta/latest.asm",
      mode: "100644",
      type: "blob",
      sha: manifestSha,
    });
    treeEntries.push({
      path: `meta/revs/${payload.revisionId}.asm`,
      mode: "100644",
      type: "blob",
      sha: manifestSha,
    });

    let baseTreeSha: string | undefined;
    if (parentCommitSha) {
      const commitResp = await this.request(
        `${this.repoBase}/git/commits/${encodeURIComponent(parentCommitSha)}`,
        "GET",
      );
      const commitData = this.parseJson<{ tree: { sha: string } }>(
        commitResp,
        "getHeadCommit",
      );
      baseTreeSha = commitData.tree.sha;
    }

    const treeResp = await this.request(`${this.repoBase}/git/trees`, "POST", {
      ...(baseTreeSha ? { base_tree: baseTreeSha } : {}),
      tree: treeEntries,
    });
    const treeData = this.parseJson<{ sha: string }>(treeResp, "createTree");

    // Commit message carries only opaque revision ID (never plaintext filenames or device names).
    const newCommitResp = await this.request(`${this.repoBase}/git/commits`, "POST", {
      message: `astralsync rev ${payload.revisionId.slice(0, 12)}`,
      tree: treeData.sha,
      parents: parentCommitSha ? [parentCommitSha] : [],
    });
    const newCommit = this.parseJson<{ sha: string }>(newCommitResp, "createCommit");

    // Strictly fast-forward (force: false) for normal sync commits.
    const updateRefResp = await this.request(
      `${this.repoBase}/git/refs/heads/${encodeURIComponent(branch)}`,
      "PATCH",
      {
        sha: newCommit.sha,
        force: false,
      },
    );
    if (updateRefResp.status === 422) {
      throw new LeaseConflictError(
        "Remote branch updated concurrently (non-fast-forward rejected). Pull and review differences.",
      );
    }
    this.parseJson(updateRefResp, "updateRef");

    return {
      newHeadRefSha: newCommit.sha,
      revisionId: payload.revisionId,
    };
  }

  /**
   * Trims repository history to the latest `keepLastN` commits (0 = keep all).
   * Uses GitHub GraphQL `updateRefs` with `beforeOid` compare-and-swap
   * (never a blind force push). Note: this is NOT secure erasure.
   */
  async trimHistory(keepLastN: number): Promise<HistoryTrimResult> {
    const n = Math.floor(keepLastN);
    if (n <= 0) {
      return { trimmed: false, keptCommits: 0, newHeadRefSha: "", reason: "History trimming disabled (0 = keep all)." };
    }
    const head = await this.getRemoteHead();
    if (!head.exists || !head.headRefSha) {
      return { trimmed: false, keptCommits: 0, newHeadRefSha: "", reason: "Empty repository" };
    }

    const s = this.settings();
    const listResp = await this.request(
      `${this.repoBase}/commits?sha=${encodeURIComponent(head.headRefSha)}&per_page=${n + 1}`,
      "GET",
    );
    const commits = this.parseJson<Array<{ sha: string; commit: { tree: { sha: string }; message: string } }>>(
      listResp,
      "listCommitsForTrim",
    );

    if (commits.length <= n) {
      return {
        trimmed: false,
        keptCommits: commits.length,
        newHeadRefSha: head.headRefSha,
        reason: `Repository already has ${commits.length} commit(s) (<= ${n}).`,
      };
    }

    // Fetch repository GraphQL node_id for updateRefs atomic lease check.
    const repoResp = await this.request(this.repoBase, "GET");
    const repoData = this.parseJson<{ node_id: string }>(repoResp, "getRepoNodeId");

    // Rebuild the newest N commits as a clean orphan chain preserving exact trees.
    const keepSlice = commits.slice(0, n).reverse(); // oldest kept -> newest kept
    let parentSha: string | null = null;
    for (const c of keepSlice) {
      const recreatedResp = await this.request(`${this.repoBase}/git/commits`, "POST", {
        message: c.commit.message,
        tree: c.commit.tree.sha,
        parents: parentSha ? [parentSha] : [],
      });
      const recreated = this.parseJson<{ sha: string }>(recreatedResp, "recreateTrimCommit");
      parentSha = recreated.sha;
    }
    const newHeadSha = parentSha!;

    // Atomic lease update via GraphQL updateRefs with beforeOid.
    const gqlResp = await this.request(`${GITHUB_API}/graphql`, "POST", {
      query: `
        mutation($input: UpdateRefsInput!) {
          updateRefs(input: $input) {
            clientMutationId
          }
        }
      `,
      variables: {
        input: {
          repositoryId: repoData.node_id,
          refUpdates: [
            {
              name: `refs/heads/${s.branch.trim()}`,
              beforeOid: head.headRefSha,
              afterOid: newHeadSha,
              force: true,
            },
          ],
        },
      },
    });
    const gqlData = this.parseJson<{
      errors?: Array<{ message: string }>;
    }>(gqlResp, "graphqlUpdateRefs");

    if (gqlData.errors && gqlData.errors.length > 0) {
      const msg = gqlData.errors.map((e) => e.message).join("; ");
      throw new LeaseConflictError(
        `History trim lease check failed (branch may have moved concurrently): ${msg}`,
      );
    }

    return {
      trimmed: true,
      keptCommits: n,
      newHeadRefSha: newHeadSha,
      reason:
        "History trimmed with beforeOid lease check. Reminder: this is NOT secure erasure.",
    };
  }
}
